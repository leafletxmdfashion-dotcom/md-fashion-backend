import { Router, type Request, type RequestHandler } from "express";

import { prisma } from "../../db/prisma";
import { correctionService, deleteSchema } from "../corrections/corrections";
import { cutFromWastageRoute } from "../wastage/wastage-sources";
import { registerCorrection } from "../corrections/registry";
import { batchCorrection } from "./cutting.corrections";

import { allRows, docNumber, sendCsv } from "../../lib/csv-export";
import { BATCH_STATUS_LABEL, label, unitShort } from "../../lib/labels";
import { errors } from "../../lib/errors";
import { actorOf, calendarOf, can, clientMeta } from "../../lib/request";
import { requireAuth } from "../auth/auth.middleware";
import { requirePermission } from "../permissions/permission.middleware";
import {
  batchListQuerySchema,
  createLotSchema,
  cuttingDraftSchema,
  idParamsSchema,
  lotListQuerySchema,
  postBatchSchema,
  previewSchema,
  reverseSchema,
  updateLotSchema,
  type BatchListQuery,
  type LotListQuery,
} from "./cutting.schema";
import { cuttingService, lotService } from "./cutting.service";

const idOf = (req: Request) => idParamsSchema.parse(req.params).id;

// Fabric cost, labour cost and earnings are only returned to users with costing.view.
const showCost = (req: Request) => can(req, "costing.view");

export function lotRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("production.view");
  const manage = requirePermission("production.manage");

  router.get("/", view, (async (req, res) => {
    // SAFETY: column params are validated by the schema; their keys are dynamic.
    const query = lotListQuerySchema.parse(req.query) as LotListQuery;

    res.json({ success: true, data: await lotService.list(query, calendarOf(req)) });
  }) satisfies RequestHandler);

  router.get("/:id", view, (async (req, res) => {
    res.json({ success: true, data: { lot: await lotService.get(idOf(req), showCost(req)) } });
  }) satisfies RequestHandler);

  router.post("/", manage, (async (req, res) => {
    const input = createLotSchema.parse(req.body);

    // Posting the new cutting needs the same right as the separate issue / finalize request.
    if (input.action && !can(req, input.action === "issue" ? "cutting.issue" : "cutting.finalize"))
      throw errors.forbidden();

    const data = await lotService.create(actorOf(req), input, clientMeta(req), showCost(req));

    res.status(201).json({ success: true, data });
  }) satisfies RequestHandler);

  router.patch("/:id", manage, (async (req, res) => {
    const lot = await lotService.update(
      actorOf(req),
      idOf(req),
      updateLotSchema.parse(req.body),
      clientMeta(req),
      showCost(req),
    );

    res.json({ success: true, data: { lot } });
  }) satisfies RequestHandler);

  router.post("/:id/cutting-batches", manage, (async (req, res) => {
    const batch = await cuttingService.create(
      actorOf(req),
      idOf(req),
      cuttingDraftSchema.parse(req.body),
      clientMeta(req),
      showCost(req),
    );

    res.status(201).json({ success: true, data: { batch } });
  }) satisfies RequestHandler);

  return router;
}

export function cuttingRoutes(): Router {
  const router = Router();

  registerCorrection(batchCorrection);

  router.use(requireAuth);
  cutFromWastageRoute(router);

  const view = requirePermission("production.view");

  router.get("/", view, (async (req, res) => {
    // SAFETY: column params are validated by the schema; their keys are dynamic.
    const query = batchListQuerySchema.parse(req.query) as BatchListQuery;

    res.json({ success: true, data: await cuttingService.list(query) });
  }) satisfies RequestHandler);

  router.get("/export", view, (async (req, res) => {
    // SAFETY: column params are validated by the schema; their keys are dynamic.
    const query = batchListQuerySchema.parse(req.query) as BatchListQuery;
    const { batches } = await cuttingService.list(allRows(query));

    sendCsv(
      req,
      res,
      "cutting",
      [
        { header: "Cutting no.", value: (b) => docNumber("CUT", b.number) },
        { header: "Date", value: (b) => b.cuttingDate },
        { header: "Lot", value: (b) => b.lot.lotNumber },
        { header: "Item / design", value: (b) => b.lot.articleName },
        { header: "Fabric", value: (b) => b.lot.fabricName },
        { header: "Unit", value: (b) => unitShort(b.lot.unit) },
        { header: "Cutting master", value: (b) => b.cuttingMaster },
        { header: "Issued", value: (b) => b.issuedKg },
        { header: "Pala", value: (b) => b.pala },
        { header: "Pieces", value: (b) => b.acceptedPieces },
        { header: "Wastage", value: (b) => b.wastageKg },
        { header: "Status", value: (b) => label(BATCH_STATUS_LABEL, b.status) },
      ],
      batches,
      (b) => b.id,
    );
  }) satisfies RequestHandler);

  // Server-side recalculation of an unsaved draft, plus the store check for what it would issue.
  router.post("/preview", view, (async (req, res) => {
    res.json({ success: true, data: await cuttingService.preview(previewSchema.parse(req.body)) });
  }) satisfies RequestHandler);

  router.get("/:id", view, (async (req, res) => {
    res.json({ success: true, data: { batch: await cuttingService.get(idOf(req), showCost(req)) } });
  }) satisfies RequestHandler);

  router.put("/:id", requirePermission("production.manage"), (async (req, res) => {
    const batch = await cuttingService.save(
      actorOf(req),
      idOf(req),
      cuttingDraftSchema.parse(req.body),
      clientMeta(req),
      showCost(req),
    );

    res.json({ success: true, data: { batch } });
  }) satisfies RequestHandler);

  // A draft is simply removed (production.manage). A cutting that holds fabric is deleted through the
  // corrections engine: cutting.reverse, or "Fix own entries" by the person who entered it; refused
  // with the stitching issues to deal with first when its pieces have gone on.
  router.delete("/:id", (async (req, res) => {
    const id = idOf(req);
    const found = await prisma.cuttingBatch.findUnique({ where: { id }, select: { status: true } });

    if (!found) throw errors.notFound("Cutting");

    if (found.status === "DELETED" || found.status === "REVERSED") {
      throw errors.conflict("This cutting has already been deleted.");
    }

    if (found.status === "DRAFT") {
      if (!can(req, "production.manage")) throw errors.forbidden();

      await cuttingService.remove(actorOf(req), id, deleteSchema.parse(req.body ?? {}).reason, clientMeta(req));
      res.json({ success: true, data: null });

      return;
    }

    const { reason, currentSeason } = deleteSchema.parse(req.body ?? {});
    const deleted = await correctionService.remove(actorOf(req), "cutting-batch", id, reason, clientMeta(req), {
      currentSeason,
    });

    res.json({ success: true, data: { deleted } });
  }) satisfies RequestHandler);

  router.post("/:id/issue", requirePermission("cutting.issue"), (async (req, res) => {
    const { cutting } = postBatchSchema.parse(req.body ?? {});

    // Saving edits along with it needs the right to save them on their own.
    if (cutting && !can(req, "production.manage")) throw errors.forbidden();

    const batch = await cuttingService.issue(actorOf(req), idOf(req), clientMeta(req), showCost(req), cutting);

    res.status(201).json({ success: true, data: { batch } });
  }) satisfies RequestHandler);

  router.post("/:id/finalize", requirePermission("cutting.finalize"), (async (req, res) => {
    const { cutting } = postBatchSchema.parse(req.body ?? {});

    // Saving edits along with it needs the right to save them on their own.
    if (cutting && !can(req, "production.manage")) throw errors.forbidden();

    const batch = await cuttingService.finalize(actorOf(req), idOf(req), clientMeta(req), showCost(req), cutting);

    res.status(201).json({ success: true, data: { batch } });
  }) satisfies RequestHandler);

  router.post("/:id/reverse", requirePermission("cutting.reverse"), (async (req, res) => {
    const { reason } = reverseSchema.parse(req.body);


    const batch = await cuttingService.reverse(actorOf(req), idOf(req), reason, clientMeta(req), showCost(req));

    res.status(201).json({ success: true, data: { batch } });
  }) satisfies RequestHandler);

  return router;
}
