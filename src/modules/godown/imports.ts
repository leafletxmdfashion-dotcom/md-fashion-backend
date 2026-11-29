import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";

import { prisma, Prisma, transaction } from "../../db/prisma";
import { businessDate, factoryToday } from "../../lib/business-date";
import { AppError, ErrorCode, errors } from "../../lib/errors";
import { contains, page } from "../../lib/list-query";
import { actorOf, can, clientMeta } from "../../lib/request";
import { activeAtSeason } from "../../lib/season-query";
import { articleService } from "../articles/article.service";
import { recordAudit } from "../audit/audit.service";
import { requireAuth } from "../auth/auth.middleware";
import { articleRef } from "../cutting/cutting.schema";
import { requirePermission } from "../permissions/permission.middleware";
import type { AuthContext, ClientMeta } from "../sessions/session.types";
import { paisaText, toPaisa } from "../stitching/stitching.split";
import { importNumber, itemSizeLabels, lockStock } from "./godown.service";

// Vendor imports: finished items bought from other vendors, put straight into the godown. One
// import is one vendor bill with lines per item and size at the bought rate (amount = pieces ×
// rate, exact in paisa). Each line posts an IMPORT_IN godown movement, so the pieces join the same
// stock as packed goods and leave by the same dispatches. Nothing is edited: reversing posts
// IMPORT_REVERSAL movements, refused while any of those pieces are no longer in the godown.
//
// Lock order (as dispatch): godown stock rows, then the import.

type Tx = Prisma.TransactionClient;

function fieldError(path: string, message: string): AppError {
  return new AppError(400, ErrorCode.VALIDATION_ERROR, message, { [path]: [message] });
}

function audit(actor: AuthContext, meta: ClientMeta) {
  return { actorUserId: actor.user.id, sessionId: actor.sessionId, meta };
}

const pcs = (count: number) => `${count.toLocaleString("en-IN")} piece${count === 1 ? "" : "s"}`;

const money = (value: string | Prisma.Decimal) => new Prisma.Decimal(value).toFixed(2);

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep this under ${max} characters.`)
    .nullish()
    .transform((value) => value || null);

// ── Schemas ────────────────────────────────────────────────────────────────

export const importSchema = z
  .strictObject({
    importDate: businessDate,
    vendor: z.string().trim().min(1, "Enter the vendor.").max(100, "Keep the name under 100 characters."),
    billNo: text(40),
    notes: text(500),
    lines: z
      .array(
        z.strictObject({
          article: articleRef,
          sizeLabel: z.string().trim().min(1, "Enter the size.").max(20, "Keep the size under 20 characters."),
          quantity: z
            .number({ error: "Enter the pieces." })
            .int("Use whole pieces.")
            .min(1, "Enter at least 1 piece.")
            .max(1_000_000, "Too many pieces."),
          rate: z
            .number({ error: "Enter the rate per piece." })
            .min(0, "Rate cannot be negative.")
            .max(9_999_999, "Rate is too large.")
            .multipleOf(0.01, "Use at most 2 decimals."),
        }),
      )
      .min(1, "Add at least one item.")
      .max(300, "Add at most 300 lines."),
  })
  .superRefine((input, ctx) => {
    const seen = new Set<string>();

    input.lines.forEach((line, index) => {
      const item = "id" in line.article ? line.article.id : line.article.name.toLowerCase().replace(/[^a-z0-9]+/g, "");
      const key = `${item}|${line.sizeLabel.toLowerCase()}`;

      if (seen.has(key))
        ctx.addIssue({ code: "custom", path: ["lines", index, "sizeLabel"], message: "Listed twice." });

      seen.add(key);
    });
  });

export type ImportInput = z.infer<typeof importSchema>;

const STATUSES = ["POSTED", "REVERSED"] as const;

export const importListSchema = z.object({
  search: z.string().trim().max(100).optional(),
  seasonId: z.uuid().optional(),
  status: z.enum(STATUSES).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

const reverseSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(500),
});

const idSchema = z.object({ id: z.uuid() });

// ── Reads ──────────────────────────────────────────────────────────────────

interface ImportRow {
  id: string;
  number: number;
  import_date: string;
  vendor: string;
  bill_no: string | null;
  notes: string | null;
  pieces: number;
  amount: string;
  status: string;
  items: number;
  item_names: string | null;
  created_by: string;
  created_at: Date;
  reversed_at: Date | null;
  reversed_by: string | null;
  reversal_reason: string | null;
}

const importSelect = (seasonId?: string) => Prisma.sql`
  SELECT v.id, v.number, v.import_date::text AS import_date, v.vendor, v.bill_no, v.notes, v.pieces,
         v.amount::text AS amount, CASE WHEN ${activeAtSeason("v.reversed_at", seasonId)} THEN 'POSTED' ELSE 'REVERSED' END AS status,
         (SELECT count(DISTINCT article_id)::int FROM vendor_import_lines WHERE import_id = v.id) AS items,
         (SELECT string_agg(DISTINCT a.name, ', ') FROM vendor_import_lines il JOIN articles a ON a.id = il.article_id
           WHERE il.import_id = v.id) AS item_names,
         cu.name AS created_by, v.created_at,
         CASE WHEN ${activeAtSeason("v.reversed_at", seasonId)} THEN NULL ELSE v.reversed_at END AS reversed_at,
         ru.name AS reversed_by, v.reversal_reason
  FROM vendor_imports v
  JOIN users cu ON cu.id = v.created_by
  LEFT JOIN users ru ON ru.id = v.reversed_by`;

function dto(row: ImportRow, showMoney: boolean) {
  return {
    id: row.id,
    number: row.number,
    code: importNumber(row.number),
    date: row.import_date,
    vendor: row.vendor,
    billNo: row.bill_no,
    notes: row.notes,
    status: row.status as (typeof STATUSES)[number],
    pieces: row.pieces,
    items: row.items,
    itemNames: row.item_names ?? "",
    /** Bill total; null without costing.view. */
    amount: showMoney ? money(row.amount) : null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    reversal: row.reversed_at ? { at: row.reversed_at, by: row.reversed_by, reason: row.reversal_reason } : null,
  };
}

/** "IM-3", "im0003", "3" → 3. */
function numberOf(text: string): number | null {
  const match = /^(?:im-?)?0*(\d{1,9})$/i.exec(text.trim());

  return match ? Number(match[1]) : null;
}

async function list(query: z.infer<typeof importListSchema>, showMoney: boolean) {
  const clauses: Prisma.Sql[] = [Prisma.sql`true`];

  if (query.seasonId) clauses.push(Prisma.sql`v.season_id = ${query.seasonId}::uuid`);

  if (query.status) clauses.push(query.status === "POSTED"
    ? activeAtSeason("v.reversed_at", query.seasonId)
    : Prisma.sql`NOT ${activeAtSeason("v.reversed_at", query.seasonId)}`);

  if (query.search) {
    const pattern = contains(query.search);
    const number = numberOf(query.search);

    clauses.push(Prisma.sql`(lower(v.vendor) LIKE ${pattern} OR lower(COALESCE(v.bill_no, '')) LIKE ${pattern}
      OR EXISTS (SELECT 1 FROM vendor_import_lines il JOIN articles a ON a.id = il.article_id
                 WHERE il.import_id = v.id AND a.search_text LIKE ${pattern})
      ${number === null ? Prisma.empty : Prisma.sql`OR v.number = ${number}`})`);
  }

  const filter = Prisma.sql`WHERE ${Prisma.join(clauses, " AND ")}`;
  const [rows, [summary]] = await Promise.all([
    prisma.$queryRaw<ImportRow[]>`${importSelect(query.seasonId)} ${filter} ORDER BY v.import_date DESC, v.number DESC ${page(query)}`,
    prisma.$queryRaw<{ total: number; pieces: number; amount: string; vendors: number }[]>`
      SELECT count(*)::int AS total,
             COALESCE(sum(v.pieces) FILTER (WHERE ${activeAtSeason("v.reversed_at", query.seasonId)}), 0)::int AS pieces,
             COALESCE(sum(v.amount) FILTER (WHERE ${activeAtSeason("v.reversed_at", query.seasonId)}), 0)::text AS amount,
             count(DISTINCT lower(v.vendor)) FILTER (WHERE ${activeAtSeason("v.reversed_at", query.seasonId)})::int AS vendors
      FROM vendor_imports v ${filter}`,
  ]);

  return {
    imports: rows.map((row) => dto(row, showMoney)),
    total: summary!.total,
    /** Posted imports matching the search: pieces, bill total and vendors. */
    summary: {
      pieces: summary!.pieces,
      amount: showMoney ? money(summary!.amount) : null,
      vendors: summary!.vendors,
    },
  };
}

async function get(id: string, showMoney: boolean, seasonId?: string) {
  const [row] = await prisma.$queryRaw<ImportRow[]>`${importSelect(seasonId)} WHERE v.id = ${id}::uuid`;

  if (!row) throw errors.notFound("Import");

  const lines = await prisma.vendorImportLine.findMany({
    where: { importId: id },
    orderBy: { position: "asc" },
    include: { article: { select: { id: true, code: true, name: true } } },
  });

  return {
    ...dto(row, showMoney),
    lines: lines.map((line) => ({
      article: line.article,
      sizeLabel: line.sizeLabel,
      quantity: line.quantity,
      rate: showMoney ? money(line.rate) : null,
      amount: showMoney ? money(line.amount) : null,
    })),
  };
}

/** Vendors imported from, most recent first, for the form. */
async function vendors() {
  const rows = await prisma.$queryRaw<{ vendor: string }[]>`
    SELECT vendor FROM (SELECT DISTINCT ON (lower(vendor)) vendor, created_at FROM vendor_imports
                        ORDER BY lower(vendor), created_at DESC) v
    ORDER BY created_at DESC LIMIT 50`;

  return rows.map((row) => row.vendor);
}

// ── Writes ─────────────────────────────────────────────────────────────────

async function create(actor: AuthContext, input: ImportInput, meta: ClientMeta) {
  const id = await transaction(async (tx) => {
    // Items first (found by name or added), so two lines naming one item resolve to it once.
    const articles: { id: string; name: string }[] = [];

    for (const [index, line] of input.lines.entries()) {
      try {
        articles.push(await articleService.resolve(tx, actor, line.article, null, meta));
      } catch (caught) {
        if (caught instanceof AppError && caught.details?.article) {
          throw fieldError(`lines.${index}.article`, caught.details.article[0] ?? "Choose the item.");
        }

        throw caught;
      }
    }

    // Each size as the item already spells it, so the pieces join its existing stock ("xl" → "XL").
    const sizes = await itemSizeLabels(
      tx,
      input.lines.map((line, index) => ({ articleId: articles[index]!.id, sizeLabel: line.sizeLabel })),
    );
    const seen = new Set<string>();

    sizes.forEach((size, index) => {
      const key = `${articles[index]!.id}|${size.toLowerCase()}`;

      if (seen.has(key)) throw fieldError(`lines.${index}.sizeLabel`, "Listed twice.");

      seen.add(key);
    });

    // Same lock order as dispatch: the stock rows of every item size this bill adds to.
    const before = await lockStock(
      tx,
      sizes.map((sizeLabel, index) => ({ articleId: articles[index]!.id, sizeLabel })),
    );

    const amounts = input.lines.map((line) => toPaisa(line.rate) * BigInt(line.quantity));
    const total = amounts.reduce((sum, amount) => sum + amount, 0n);
    if (total > 99_999_999_999_999n) throw fieldError("lines", "Bill total is too large.");
    const pieces = input.lines.reduce((sum, line) => sum + line.quantity, 0);
    const date = new Date(input.importDate);
    const created = await tx.vendorImport.create({
      data: {
        importDate: date,
        vendor: input.vendor,
        billNo: input.billNo,
        notes: input.notes,
        pieces,
        amount: paisaText(total),
        createdById: actor.user.id,
        lines: {
          createMany: {
            data: input.lines.map((line, position) => ({
              articleId: articles[position]!.id,
              sizeLabel: sizes[position]!,
              position,
              quantity: line.quantity,
              rate: line.rate,
              amount: paisaText(amounts[position]!),
            })),
          },
        },
      },
      select: { id: true, number: true },
    });

    await tx.godownMovement.createMany({
      data: input.lines.map((line, index) => ({
        articleId: articles[index]!.id,
        sizeLabel: sizes[index]!,
        movementDate: date,
        type: "IMPORT_IN",
        qtyIn: line.quantity,
        importId: created.id,
        createdById: actor.user.id,
      })),
    });
    await recordAudit(tx, {
      type: "IMPORT_POSTED",
      ...audit(actor, meta),
      metadata: {
        importId: created.id,
        vendor: input.vendor,
        pieces,
        amount: paisaText(total),
        // The stock each line joined, so a merge into an existing item can be traced: "T-shirt XL: 100 + 50 = 150".
        lines: input.lines.map((line, index) => {
          const had = before.get(`${articles[index]!.id}|${sizes[index]}`) ?? 0;

          return `${articles[index]!.name} ${sizes[index]}: ${had} + ${line.quantity} = ${had + line.quantity}`;
        }),
      },
    });

    return created.id;
  });

  return get(id, actor.user.permissions.has("costing.view"));
}

async function reverse(actor: AuthContext, id: string, reason: string, meta: ClientMeta) {
  await transaction(async (tx: Tx) => {
    const lines = await tx.godownMovement.findMany({ where: { importId: id, type: "IMPORT_IN" } });

    // Stock rows first (dispatch order), then the import.
    const balances = lines.length ? await lockStock(tx, lines) : new Map<string, number>();
    const [found] = await tx.$queryRaw<{ number: number; status: string }[]>`
      SELECT number, status FROM vendor_imports WHERE id = ${id}::uuid FOR UPDATE`;

    if (!found) throw errors.notFound("Import");

    const code = importNumber(found.number);

    if (found.status === "REVERSED") throw errors.conflict(`${code} has already been reversed.`);

    const articles = await tx.article.findMany({
      where: { id: { in: [...new Set(lines.map((line) => line.articleId))] } },
      select: { id: true, name: true },
    });
    const nameOf = new Map(articles.map((article) => [article.id, article.name]));
    const left = (line: { articleId: string; sizeLabel: string }) =>
      balances.get(`${line.articleId}|${line.sizeLabel}`) ?? 0;
    const short = lines.filter((line) => left(line) < line.qtyIn);

    if (short.length > 0) {
      throw errors.conflict(
        `Some of ${code}'s pieces have left the godown: ${short
          .map((line) => `${nameOf.get(line.articleId)} ${line.sizeLabel} (${pcs(left(line))} left of ${line.qtyIn})`)
          .join(", ")}. Reverse those dispatches first.`,
      );
    }

    const date = new Date(factoryToday());

    await tx.godownMovement.createMany({
      data: lines.map((line) => ({
        articleId: line.articleId,
        sizeLabel: line.sizeLabel,
        movementDate: date,
        type: "IMPORT_REVERSAL",
        qtyOut: line.qtyIn,
        importId: id,
        reason,
        createdById: actor.user.id,
      })),
    });
    await tx.vendorImport.update({
      where: { id },
      data: { status: "REVERSED", reversedAt: new Date(), reversedById: actor.user.id, reversalReason: reason },
    });
    await recordAudit(tx, { type: "IMPORT_REVERSED", ...audit(actor, meta), metadata: { importId: id, reason } });
  });

  return get(id, actor.user.permissions.has("costing.view"));
}

export const importService = { list, get, vendors, create, reverse };

// ── Routes (mounted at /godown/imports) ────────────────────────────────────

const idOf = (req: Request) => idSchema.parse(req.params).id;

export function importRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  const view = requirePermission("godown.view");
  const manage = requirePermission("godown.import");
  const showMoney = (req: Request) => can(req, "costing.view");

  router.get("/", view, (async (req, res) => {
    res.json({ success: true, data: await list(importListSchema.parse(req.query), showMoney(req)) });
  }) satisfies RequestHandler);

  router.get("/vendors", view, (async (_req, res) => {
    res.json({ success: true, data: { vendors: await vendors() } });
  }) satisfies RequestHandler);

  router.get("/:id", view, (async (req, res) => {
    const { seasonId } = z.object({ seasonId: z.uuid().optional() }).parse(req.query);
    res.json({ success: true, data: { import: await get(idOf(req), showMoney(req), seasonId) } });
  }) satisfies RequestHandler);

  router.post("/", manage, (async (req, res) => {
    const created = await create(actorOf(req), importSchema.parse(req.body), clientMeta(req));

    res.status(201).json({ success: true, data: { import: created } });
  }) satisfies RequestHandler);

  router.post("/:id/reverse", manage, (async (req, res) => {
    const { reason } = reverseSchema.parse(req.body);

    res.json({ success: true, data: { import: await reverse(actorOf(req), idOf(req), reason, clientMeta(req)) } });
  }) satisfies RequestHandler);

  return router;
}
