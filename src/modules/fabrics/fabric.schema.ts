import { z } from "zod";

import { businessDate } from "../../lib/business-date";
import { columnQueryFields, type ColumnQuery } from "../../lib/list-query";
import { FABRIC_COLUMNS, INWARD_COLUMNS, MOVEMENT_COLUMNS, MOVEMENT_TYPES } from "./fabric.columns";

export { MOVEMENT_TYPES };
export const FABRIC_UNITS = ["KG", "METER"] as const;

/** Blank strings become null so optional columns stay NULL rather than ''. */
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep this under ${max} characters.`)
    .nullish()
    .transform((value) => value || null);

const reason = z
  .string()
  .trim()
  .min(3, "Give a reason (at least 3 characters).")
  .max(500, "Keep the reason under 500 characters.");

/** True when `value` has at most `places` decimals, allowing for float noise (0.1 + 0.2). */
const hasPlaces = (value: number, places: number) => {
  const scaled = value * 10 ** places;
  return Math.abs(scaled - Math.round(scaled)) < 1e-6;
};

// Columns are numeric(12,3) quantity, numeric(12,2) rate, numeric(14,2) amount: values are
// rejected rather than rounded on insert, so what the user confirms is what is stored.
const quantity = z
  .number({ error: "Enter a quantity." })
  .positive("Quantity must be more than zero.")
  .max(999_999_999, "Quantity is too large.")
  .refine((value) => hasPlaces(value, 3), "Use at most 3 decimals for quantity.");

export const MAX_AMOUNT = 999_999_999_999.99;

const rate = z
  .number({ error: "Enter a rate." })
  .min(0, "Rate cannot be negative.")
  .max(99_999_999, "Rate is too large.")
  .refine((value) => hasPlaces(value, 2), "Use at most 2 decimals for rate.");

// Inner spaces are collapsed so "Cotton  Jersey" is the same fabric as "Cotton Jersey".
const fabricName = z
  .string({ error: "Enter the fabric name." })
  .trim()
  .min(1, "Enter the fabric name.")
  .max(100, "Keep the name under 100 characters.")
  .transform((value) => value.replace(/\s+/g, " "));

/**
 * A purchase names its fabric. An existing name (any case) adds to that fabric, and
 * its reorder level and description are updated when sent; a new name creates the
 * fabric with a generated code.
 */
export const createInwardSchema = z
  .strictObject({
    fabricName,
    unit: z.enum(FABRIC_UNITS, { error: "Choose a unit." }),
    // Left out: an existing fabric keeps its own. Null clears it.
    lowStockThreshold: z.number().min(0, "Reorder level cannot be negative.").max(999_999_999).nullish(),
    description: z
      .string()
      .trim()
      .max(500, "Keep this under 500 characters.")
      .nullish()
      .transform((value) => (value === undefined ? undefined : value || null)),
    inwardDate: businessDate,
    quantity,
    /** True when the fabric came before its bill: no rate yet, added later with Add bill. */
    billPending: z.boolean().default(false),
    rate: rate.nullish().transform((value) => value ?? null),
    supplier: optionalText(100),
    invoiceRef: optionalText(50),
    notes: optionalText(500),
  })
  .superRefine((input, ctx) => {
    if (input.billPending && input.rate !== null) {
      ctx.addIssue({ code: "custom", path: ["rate"], message: "Leave the rate for when the bill comes." });
    } else if (!input.billPending && input.rate === null) {
      ctx.addIssue({ code: "custom", path: ["rate"], message: "Enter a rate, or mark the bill as not received yet." });
    } else if (input.rate !== null && input.quantity * input.rate > MAX_AMOUNT) {
      ctx.addIssue({ code: "custom", path: ["rate"], message: "Amount (quantity × rate) is too large." });
    }
  });

/** The bill of a purchase that came before it: the rate, and supplier and invoice if not typed yet. */
export const addBillSchema = z.strictObject({
  rate,
  supplier: optionalText(100),
  invoiceRef: optionalText(50),
  notes: optionalText(500),
});

export type AddBillInput = z.infer<typeof addBillSchema>;

/** Fixing a fabric's details. The code is generated and never edited. */
export const updateFabricSchema = z.strictObject({
  name: fabricName,
  unit: z.enum(FABRIC_UNITS, { error: "Choose a unit." }),
  lowStockThreshold: z.number().min(0, "Reorder level cannot be negative.").max(999_999_999).nullish().default(null),
  description: optionalText(500),
});

/**
 * A fabric added on its own (no purchase, no stock): a name to attribute scrap or wastage to.
 * An existing name is that fabric.
 */
export const createFabricSchema = z.strictObject({
  name: fabricName,
  unit: z.enum(FABRIC_UNITS, { error: "Choose a unit." }),
});

/** Pickers. Default: fabrics in use. scope=all: every fabric, zero stock included; searchable, paged. */
export const fabricOptionsQuerySchema = z.object({
  scope: z.enum(["used", "all"]).default("used"),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(100_000).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type FabricOptionsQuery = z.infer<typeof fabricOptionsQuerySchema>;

export const reverseInwardSchema = z.strictObject({ reason });

/**
 * Editing a purchase. Supplier, invoice and notes change in place; a new date, quantity or rate
 * posts a corrected revision. Rate: a number, null = bill not received yet, left out = unchanged
 * (people who cannot see prices leave it out).
 */
export const editInwardSchema = z
  .strictObject({
    /** Left out = same fabric. Another name moves the purchase there (or renames a typo fabric). */
    fabricName: fabricName.optional(),
    inwardDate: businessDate,
    quantity,
    rate: rate.nullable().optional(),
    supplier: optionalText(100),
    invoiceRef: optionalText(50),
    notes: optionalText(500),
  })
  .superRefine((input, ctx) => {
    if (input.rate != null && input.quantity * input.rate > MAX_AMOUNT) {
      ctx.addIssue({ code: "custom", path: ["rate"], message: "Amount (quantity × rate) is too large." });
    }
  });

export type EditInwardInput = z.infer<typeof editInwardSchema>;
/** An edit with the rate settled (kept when left out). */
export type EditInwardValues = Omit<EditInwardInput, "rate"> & { rate: number | null };

/** Delete: the reason is optional. */
export const deleteInwardSchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(500, "Keep this under 500 characters.")
    .nullish()
    .transform((value) => value || null),
  /** A purchase of an ended season: post the correction today, in the open season. */
  currentSeason: z.boolean().optional(),
});

export const adjustmentSchema = z.strictObject({
  direction: z.enum(["IN", "OUT"], { error: "Choose increase or reduce." }),
  quantity,
  reason,
});

export const idParamsSchema = z.object({ id: z.uuid() });

const page = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};
const search = { search: z.string().trim().max(100).optional() };

// Unless the status column is filtered, the master shows active fabrics only.
export const fabricListQuerySchema = z.object({
  ...search,
  stock: z.enum(["low", "out"]).optional(),
  /** Stock as it stood at the end of this day (a past season's close), from the ledger. */
  asOf: z.iso.date().optional(),
  seasonId: z.uuid().optional(),
  ...columnQueryFields(FABRIC_COLUMNS),
  ...page,
});

export const inwardListQuerySchema = z.object({
  ...search,
  fabricId: z.uuid().optional(),
  /** PENDING = fabric received, bill not added yet. */
  billStatus: z.enum(["PENDING", "BILLED"]).optional(),
  /** "1": also list deleted purchases. */
  deleted: z
    .enum(["1"])
    .optional()
    .transform((value) => value === "1"),
  ...columnQueryFields(INWARD_COLUMNS),
  ...page,
});

export const movementListQuerySchema = z.object({
  ...search,
  fabricId: z.uuid().optional(),
  /** One purchase: the stock entries of all its versions (edits and delete included). */
  purchaseId: z.uuid().optional(),
  /** "1": also list deleted or replaced purchases and the entries that cancelled them. */
  deleted: z
    .enum(["1"])
    .optional()
    .transform((value) => value === "1"),
  ...columnQueryFields(MOVEMENT_COLUMNS),
  ...page,
});

export type UpdateFabricInput = z.infer<typeof updateFabricSchema>;
export type CreateInwardInput = z.infer<typeof createInwardSchema>;
export type AdjustmentInput = z.infer<typeof adjustmentSchema>;
export type FabricListQuery = z.infer<typeof fabricListQuerySchema> & ColumnQuery;
export type InwardListQuery = z.infer<typeof inwardListQuerySchema> & ColumnQuery;
export type MovementListQuery = z.infer<typeof movementListQuerySchema> & ColumnQuery;
export type MovementType = (typeof MOVEMENT_TYPES)[number];
