import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { CATEGORY_LABEL, karigarCode, label, PAY_MODE_LABEL } from "../../lib/labels";
import { allRows, sendCsv } from "../../lib/csv-export";
import { actorOf, can, clientMeta } from "../../lib/request";
import { requireAuth } from "../auth/auth.middleware";
import { requireAnyPermission, requirePermission } from "../permissions/permission.middleware";
import {
  duplicateQuerySchema,
  membershipSchema,
  karigarListQuerySchema,
  karigarOptionsQuerySchema,
  karigarSchema,
  type KarigarListQuery,
} from "./karigar.schema";
import { karigarService, type PayVisibility } from "./karigar.service";
import { duplicateCandidates } from "./season-roster";
import { prisma } from "../../db/prisma";

const SEASON_STATUS_LABEL = { ACTIVE: "Active", ARCHIVED: "Archived", NOT_ENROLLED: "Not enrolled" };

const idOf = (req: Request) => z.object({ id: z.uuid() }).parse(req.params).id;

// Pay rates and lifetime earnings are prices: only with See prices & costs.
const payOf = (req: Request): PayVisibility => ({
  rate: can(req, "costing.view"),
  earned: can(req, "costing.view"),
});

/** The person as typed; a rate from someone who may not see rates is ignored (the current one stays). */
const personOf = (req: Request) => {
  const { payRate, ...rest } = karigarSchema.parse(req.body);

  return can(req, "costing.view") && payRate !== undefined ? { ...rest, payRate } : rest;
};

export function karigarRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const manage = requirePermission("karigar.manage");

  router.get("/", requirePermission("karigar.view"), (async (req, res) => {
    // SAFETY: column params are validated by the schema; their keys are dynamic.
    const query = karigarListQuerySchema.parse(req.query) as KarigarListQuery;

    res.json({ success: true, data: await karigarService.list(query, payOf(req)) });
  }) satisfies RequestHandler);

  router.get("/export", requirePermission("karigar.view"), (async (req, res) => {
    // SAFETY: column params are validated by the schema; their keys are dynamic.
    const query = karigarListQuerySchema.parse(req.query) as KarigarListQuery;
    const pay = payOf(req);
    const { karigars } = await karigarService.list(allRows(query), pay);
    type Person = (typeof karigars)[number];

    sendCsv(
      req,
      res,
      "staff-and-karigars",
      [
        { header: "Code", value: (k: Person) => karigarCode(k.number) },
        { header: "Name", value: (k: Person) => k.name },
        { header: "Phone", value: (k: Person) => k.phone },
        { header: "Works as", value: (k: Person) => label(CATEGORY_LABEL, k.category) },
        { header: "Paid", value: (k: Person) => label(PAY_MODE_LABEL, k.payMode) },
        ...(pay.rate ? [{ header: "Rate", value: (k: Person) => k.payRate }] : []),
        ...(pay.earned ? [{ header: "Earned", value: (k: Person) => k.earned }] : []),
        { header: "Login", value: (k: Person) => k.user?.email ?? k.user?.phone },
        { header: "Status", value: (k: Person) => (k.active ? "Active" : "Inactive") },
        ...(query.roster || query.seasonId
          ? [{ header: "Season", value: (k: Person) => label(SEASON_STATUS_LABEL, k.seasonStatus) }]
          : []),
        { header: "Notes", value: (k: Person) => k.notes },
      ],
      karigars,
      (k) => k.id,
    );
  }) satisfies RequestHandler);

  // Pickers (cutting master, Jogadi members, rework assignee, packer, payee), so those screens' users can choose people.
  router.get(
    "/options",
    requireAnyPermission("production.view", "karigar.view", "stitching.view", "packing.manage", "payments.view"),
    (async (req, res) => {
      const { category, purpose, scope } = karigarOptionsQuerySchema.parse(req.query);
      const karigars = await karigarService.options(category, purpose, scope === "all");

      res.json({ success: true, data: { karigars } });
    }) satisfies RequestHandler,
  );

  // Shown while adding a person, so the same worker is restored instead of entered twice.
  router.get("/duplicate-candidates", manage, (async (req, res) => {
    const { name, phone } = duplicateQuerySchema.parse(req.query);

    res.json({ success: true, data: { candidates: await duplicateCandidates(prisma, name, phone) } });
  }) satisfies RequestHandler);

  router.get("/:id", requirePermission("karigar.view"), (async (req, res) => {
    res.json({ success: true, data: { karigar: await karigarService.get(idOf(req), payOf(req)) } });
  }) satisfies RequestHandler);

  router.post("/", manage, (async (req, res) => {
    const saved = await karigarService.create(actorOf(req), personOf(req), clientMeta(req), payOf(req));

    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({ success: true, data: saved });
  }) satisfies RequestHandler);

  router.patch("/:id/status", manage, (async (req, res) => {
    const { active } = z.strictObject({ active: z.boolean() }).parse(req.body);
    const karigar = await karigarService.setActive(actorOf(req), idOf(req), active, clientMeta(req), payOf(req));

    res.json({ success: true, data: { karigar } });
  }) satisfies RequestHandler);

  router.patch("/:id/season-membership", manage, (async (req, res) => {
    const input = membershipSchema.parse(req.body);
    const karigar = await karigarService.setMembership(actorOf(req), idOf(req), input, clientMeta(req), payOf(req));

    res.json({ success: true, data: { karigar } });
  }) satisfies RequestHandler);

  router.put("/:id", manage, (async (req, res) => {
    const saved = await karigarService.update(actorOf(req), idOf(req), personOf(req), clientMeta(req), payOf(req));

    res.setHeader("Cache-Control", "no-store");
    res.json({ success: true, data: saved });
  }) satisfies RequestHandler);

  return router;
}
