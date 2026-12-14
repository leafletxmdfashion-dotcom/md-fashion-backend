import { z } from "zod";

import { businessDate } from "../../lib/business-date";
import { columnQueryFields, type ColumnQuery, type ColumnSpecs } from "../../lib/list-query";
import { KARIGAR_CATEGORIES } from "../karigars/karigar.schema";

/** Entries recorded by hand. Earnings come from cutting, stitching, rework and packing. */
export const MANUAL_TYPES = ["PAYMENT", "ADVANCE", "EXPENSE", "CREDIT", "RECOVERY"] as const;

export type ManualType = (typeof MANUAL_TYPES)[number];

/** Ledger types of entries made with one of the business's own kinds (money_entry_kinds). */
export const OTHER_TYPES = ["OTHER_PLUS", "OTHER_MINUS"] as const;

/** Manual entries that can be reversed on the payments screen. */
export const REVERSIBLE_TYPES: readonly string[] = [...MANUAL_TYPES, ...OTHER_TYPES];

/** What an entry does to the balance: + the business owes the person more, − less (or the person owes). */
export const SIGN: Record<ManualType, 1 | -1> = { PAYMENT: -1, ADVANCE: -1, EXPENSE: -1, CREDIT: 1, RECOVERY: 1 };

export const LABEL: Record<string, string> = {
  EARNING: "Earning",
  EARNING_REVERSAL: "Earning reversed",
  PAYMENT: "Payment",
  ADVANCE: "Advance / loan",
  EXPENSE: "Expense",
  CREDIT: "Credit",
  RECOVERY: "Money received back",
  OTHER_PLUS: "Other (+)",
  OTHER_MINUS: "Other (−)",
  ENTRY_REVERSAL: "Reversal",
};

/** Kinds an entry is counted under: a reversal counts under what it reverses. */
export const KINDS = ["EARNING", "PAYMENT", "ADVANCE", "EXPENSE", "CREDIT", "RECOVERY", "OTHER"] as const;

export const LEDGER_COLUMNS: ColumnSpecs = {
  date: { type: "date", sql: "x.entry_date", seasonSql: "x.season_id" },
  kind: { type: "enum", sql: "x.kind", values: KINDS },
  amount: { type: "number", sql: "x.amount" },
  person: { type: "text", sql: "k.search_text", sortSql: "k.name" },
  method: { type: "enum", sql: "x.method", values: ["CASH", "BANK", "WALLET"] },
};

export const PEOPLE_COLUMNS: ColumnSpecs = {
  name: { type: "text", sql: "k.search_text", sortSql: "k.name" },
  category: { type: "enum", sql: "k.category", values: KARIGAR_CATEGORIES },
  balance: { type: "number", sql: "COALESCE(t.balance, 0)" },
  earned: { type: "number", sql: "COALESCE(t.earned, 0)" },
  paid: { type: "number", sql: "COALESCE(t.paid, 0)" },
  last: { type: "date", sql: "t.last_date" },
};

const text = (max: number) =>
  z
    .string()
    .trim()
    .max(max, `Keep this under ${max} characters.`)
    .nullish()
    .transform((value) => value || null);

export const entrySchema = z
  .strictObject({
    karigarId: z.uuid("Choose the person."),
    /** A built-in kind, or… */
    type: z.enum(MANUAL_TYPES, { error: "Choose what this is." }).optional(),
    /** …one of the business's own kinds. */
    kindId: z.uuid("Choose what this is.").optional(),
    amount: z
      .number({ error: "Enter the amount." })
      .positive("Enter an amount above zero.")
      .max(99_999_999, "Amount is too large.")
      .multipleOf(0.01, "Use at most 2 decimals (paisa)."),
    entryDate: businessDate,
    method: z
      .enum(["CASH", "BANK", "WALLET"])
      .nullish()
      .transform((value) => value ?? null),
    category: text(40),
    reference: text(60),
    note: text(300),
  })
  .refine((entry) => Boolean(entry.type) !== Boolean(entry.kindId), {
    path: ["type"],
    message: "Choose what this is.",
  });

const kindName = z
  .string({ error: "Name the kind of entry." })
  .trim()
  .transform((name) => name.replace(/\s+/g, " "))
  .pipe(z.string().min(2, "Use at least 2 characters.").max(40, "Keep this under 40 characters."));

export const kindSchema = z.strictObject({
  name: kindName,
  /** +1 adds to the balance (we owe them more), -1 takes from it. */
  sign: z.union([z.literal(1), z.literal(-1)], { error: "Choose whether it adds to or takes from the balance." }),
  movesMoney: z.boolean().default(false),
});

export const kindUpdateSchema = z
  .strictObject({ name: kindName.optional(), active: z.boolean().optional() })
  .refine((update) => update.name !== undefined || update.active !== undefined, { message: "Nothing to change." });

export type KindInput = z.infer<typeof kindSchema>;
export type KindUpdate = z.infer<typeof kindUpdateSchema>;

/** Delete: the reason is optional. */
export const deleteEntrySchema = z.strictObject({
  reason: z
    .string()
    .trim()
    .max(300, "Keep this under 300 characters.")
    .nullish()
    .transform((value) => value || null),
});

export const reverseSchema = z.strictObject({
  reason: z.string().trim().min(3, "Give a reason (at least 3 characters).").max(300),
});

const listPage = {
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};

export const ledgerQuerySchema = z.object({
  ...listPage,
  karigarId: z.uuid().optional(),
  /** "1": also list deleted entries and the opposite entries that cancelled them. */
  deleted: z
    .enum(["1"])
    .optional()
    .transform((value) => value === "1"),
  ...columnQueryFields(LEDGER_COLUMNS),
});

export const peopleQuerySchema = z.object({
  ...listPage,
  balance: z.enum(["owed", "owing", "settled"]).optional(),
  active: z.enum(["true", "false"]).optional(),
  /** Balances as they stood at the end of this day (a past season's close). */
  asOf: z.iso.date().optional(),
  /** Start of the period the summary figures cover (default: the month of asOf, or this month). */
  from: z.iso.date().optional(),
  seasonId: z.uuid().optional(),
  ...columnQueryFields(PEOPLE_COLUMNS),
});

export const idParamsSchema = z.object({ id: z.uuid() });

export type EntryInput = z.infer<typeof entrySchema>;

export type LedgerQuery = z.infer<typeof ledgerQuerySchema> & ColumnQuery;

export type PeopleQuery = z.infer<typeof peopleQuerySchema> & ColumnQuery;

/** A person's account over a period (a season's dates): both ends, or neither. */
export const personQuerySchema = z
  .object({ from: z.iso.date().optional(), to: z.iso.date().optional(), seasonId: z.uuid().optional() })
  .refine((query) => Boolean(query.from) === Boolean(query.to), { message: "Give both from and to, or neither." })
  .refine((query) => !query.from || !query.to || query.from <= query.to, { message: "from must be on or before to." });
