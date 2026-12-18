import { z } from "zod";

import { businessDate } from "../../lib/business-date";
import { columnQueryFields, type ColumnQuery, type ColumnSpecs } from "../../lib/list-query";

export const SPLIT_METHODS = ["EQUAL", "PERCENT", "AMOUNT"] as const;

export type SplitMethod = (typeof SPLIT_METHODS)[number];

/** Reasons offered for rejected pieces; "Other" asks for a note. */
export const REJECT_REASONS = [
  "Stain or dirt",
  "Hole or tear",
  "Wrong stitching",
  "Shade difference",
  "Wrong measurement",
  "Fabric defect",
  "Other",
] as const;

/** A reason from the list, or "Other: <what was wrong>", as the receive and rework dialogs send it. */
const listedReason = z
  .string()
  .trim()
  .max(200, "Keep the reason under 200 characters.")
  .nullish()
  .transform((value) => value || null)
  .refine((value) => value === null || value !== "Other", "Say what was wrong.")
  .refine(
    (value) => value === null || (REJECT_REASONS as readonly string[]).includes(value) || /^Other:\s*\S/.test(value),
    "Choose a reason from the list.",
  );

export const ISSUE_COLUMNS: ColumnSpecs = {
  date: { type: "date", sql: "i.issue_date", seasonSql: "i.season_id", carried: "i.period_status <> 'REVERSED' AND t.issued > t.received" },
  number: { type: "number", sql: "i.number" },
  lot: { type: "text", sql: "lp.search_text", sortSql: "lp.lot_key" },
  team: { type: "text", sql: "lower(i.team_name)", sortSql: "i.team_name" },
  operation: { type: "text", sql: "lower(i.operation)", sortSql: "i.operation" },
  issued: { type: "number", sql: "t.issued" },
  wip: { type: "number", sql: "(t.issued - t.received)" },
  status: {
    type: "enum",
    sql: "CASE WHEN i.period_status = 'REVERSED' THEN 'reversed' WHEN t.issued > t.received THEN 'open' ELSE 'done' END",
    values: ["open", "done", "reversed"],
  },
};

export const REWORK_COLUMNS: ColumnSpecs = {
  number: { type: "number", sql: "r.number" },
  date: { type: "date", sql: "r.created_at::date", seasonSql: "(SELECT season_id FROM stitching_receipts WHERE id = r.receipt_id)" },
  lot: { type: "text", sql: "lp.search_text", sortSql: "lp.lot_key" },
  team: { type: "text", sql: "lower(i.team_name)", sortSql: "i.team_name" },
  pending: { type: "number", sql: "(r.quantity - r.recovered - r.failed)" },
  status: {
    type: "enum",
    sql: "r.status",
    values: ["PENDING", "ASSIGNED", "IN_PROGRESS", "COMPLETED", "FAILED", "CANCELLED"],
  },
};

export const REJECT_COLUMNS: ColumnSpecs = {
  date: { type: "date", sql: "x.date", seasonSql: "x.season_id" },
  lot: { type: "text", sql: "lower(x.lot_number || ' ' || x.article_name)", sortSql: "x.lot_number" },
  reason: { type: "text", sql: "lower(x.reason)", sortSql: "x.reason" },
  quantity: { type: "number", sql: "x.quantity" },
};

const notes = z
  .string()
  .trim()
  .max(500, "Keep notes under 500 characters.")
  .nullish()
  .transform((value) => value || null);

const reason = z.string().trim().min(3, "Give a reason (at least 3 characters).").max(500);

/** A rate per piece in rupees; shared with packing. */
export const ratePerPiece = z
  .number({ error: "Enter the rate per piece." })
  .min(0, "Rate cannot be negative.")
  .max(99_999, "Rate is too large.")
  .multipleOf(0.01, "Use at most 2 decimals.");

/**
 * Sets a pending rate, or changes one. A change after pay was posted needs a reason: the
 * difference for pieces already paid is posted on top.
 */
export const setRateSchema = z.strictObject({
  rate: ratePerPiece,
  reason: z
    .string()
    .trim()
    .max(300, "Keep the reason under 300 characters.")
    .nullish()
    .transform((value) => value || null),
});

export type SetRateInput = z.infer<typeof setRateSchema>;

const pieces = (label: string) =>
  z
    .number({ error: `Enter ${label}.` })
    .int("Use whole pieces.")
    .min(0, "Cannot be negative.")
    .max(1_000_000, "Too many pieces.");

const issueLines = z
  .array(
    z.strictObject({
      /** Left out: bulk issue of the size, drawn from every colour cut. */
      colour: z.string().trim().max(50).default(""),
      sizeLabel: z.string().trim().min(1).max(20),
      quantity: pieces("the pieces").min(1, "Issue at least 1 piece."),
    }),
  )
  .min(1, "Enter how many pieces this team gets.")
  .max(300);

const operation = z
  .string()
  .trim()
  .min(1, "Enter the work, e.g. Full stitching.")
  .max(60, "Keep it under 60 characters.");

/**
 * Correcting an issue: the work, the notes, and how many pieces each line holds (never fewer than
 * have come back). Rate, date and who does the work are optional: left out, they stay as they are.
 */
export const issueEditSchema = z
  .strictObject({
    operation,
    notes,
    /** A new rate re-prices what was already paid (see setRate); it needs rates.manage and costing.view. */
    rate: ratePerPiece.optional(),
    /** Why the rate changed: needed once pay has been posted at the old one. */
    rateReason: z
      .string()
      .trim()
      .max(300, "Keep the reason under 300 characters.")
      .nullish()
      .transform((value) => value || null),
    issueDate: businessDate.optional(),
    /** A saved team, one karigar, or workers chosen for this work. Only while nothing has come back. */
    assignee: z
      .strictObject({
        teamId: z.uuid().optional(),
        karigarId: z.uuid().optional(),
        karigarIds: z.array(z.uuid()).min(1, "Choose the workers.").max(30, "Choose at most 30 workers.").optional(),
      })
      .refine((value) => [value.teamId, value.karigarId, value.karigarIds].filter(Boolean).length === 1, {
        message: "Choose a Jogadi team or a karigar.",
      })
      .refine((value) => new Set(value.karigarIds).size === (value.karigarIds?.length ?? 0), {
        message: "Someone is chosen twice.",
      })
      .optional(),
    lines: z
      .array(z.strictObject({ id: z.uuid(), quantity: pieces("the pieces").min(1, "Keep at least 1 piece.") }))
      .max(300)
      .default([]),
  })
  .superRefine((issue, ctx) => {
    const seen = new Set<string>();

    issue.lines.forEach((line, index) => {
      if (seen.has(line.id)) ctx.addIssue({ code: "custom", path: ["lines", index, "quantity"], message: "Listed twice." });

      seen.add(line.id);
    });
  });

export type IssueEditInput = z.infer<typeof issueEditSchema>;

/**
 * Cut pieces of one lot, issued for one kind of work at one rate to one team, or
 * divided between several. Each team gets its own issue (SI-number); all are posted
 * together or not at all.
 */
export const issueSchema = z
  .strictObject({
    lotId: z.uuid("Choose a lot."),
    operation,
    /** Blank = rate pending: pieces move as usual, pay is posted when the rate is set. */
    rate: ratePerPiece.nullish().transform((value) => value ?? null),
    issueDate: businessDate,
    notes,
    /**
     * Each entry is one assignment: a saved Jogadi team, one karigar on their own, or (karigarIds)
     * workers chosen for this work only, who share it without a team being made.
     */
    teams: z
      .array(
        z.strictObject({
          teamId: z.uuid("Choose a Jogadi team or a karigar.").optional(),
          karigarId: z.uuid("Choose a Jogadi team or a karigar.").optional(),
          karigarIds: z.array(z.uuid()).min(1, "Choose the workers.").max(30, "Choose at most 30 workers.").optional(),
          lines: issueLines,
        }),
      )
      .min(1, "Choose a Jogadi team or a karigar.")
      .max(10, "Divide between at most 10 teams or karigars."),
  })
  .superRefine((issue, ctx) => {
    const chosen = new Set<string>();

    issue.teams.forEach((team, teamIndex) => {
      // A group is the same group whatever order its people were picked in.
      const assignee = team.teamId ?? team.karigarId ?? (team.karigarIds ? [...team.karigarIds].sort().join(",") : undefined);

      if (new Set(team.karigarIds).size !== (team.karigarIds?.length ?? 0)) {
        ctx.addIssue({ code: "custom", path: ["teams", teamIndex, "karigarIds"], message: "Someone is chosen twice." });
      }

      if ([team.teamId, team.karigarId, team.karigarIds].filter(Boolean).length !== 1) {
        ctx.addIssue({
          code: "custom",
          path: ["teams", teamIndex, "teamId"],
          message: "Choose a Jogadi team or a karigar.",
        });
      } else if (chosen.has(assignee!)) {
        ctx.addIssue({ code: "custom", path: ["teams", teamIndex, "teamId"], message: "Chosen twice." });
      }

      if (assignee) chosen.add(assignee);

      const seen = new Set<string>();

      team.lines.forEach((line, index) => {
        const key = JSON.stringify([line.colour, line.sizeLabel]);

        if (seen.has(key)) {
          ctx.addIssue({
            code: "custom",
            path: ["teams", teamIndex, "lines", index, "quantity"],
            message: "Listed twice.",
          });
        }

        seen.add(key);
      });
    });
  });

export const receiptSchema = z
  .strictObject({
    receiptDate: businessDate,
    notes,
    lines: z
      .array(
        z.strictObject({
          issueLineId: z.uuid(),
          good: pieces("Good pieces"),
          rework: pieces("Rework pieces"),
          reject: pieces("Reject pieces"),
          rejectReason: listedReason,
        }),
      )
      .max(300)
      // Rows left at zero are not part of the receipt.
      .transform((lines) => lines.filter((line) => line.good + line.rework + line.reject > 0))
      .refine((lines) => lines.length > 0, "Enter the pieces received."),
    /**
     * Who is paid for this receipt: every member of the issue, switched on or off, plus anyone
     * added for it. With `splitMethod`; replaces `split`, which older screens still send.
     */
    participants: z
      .array(
        z.strictObject({
          karigarId: z.uuid(),
          included: z.boolean(),
          percent: z.number().min(0).max(100).multipleOf(0.01, "Use at most 2 decimals.").nullish(),
          amount: z.number().min(0).max(99_999_999).multipleOf(0.01, "Use at most 2 decimals.").nullish(),
        }),
      )
      .max(60)
      .optional(),
    splitMethod: z.enum(SPLIT_METHODS).optional(),
    /** Left out: the split the issue was given (equal, or the team's shares). */
    split: z
      .strictObject({
        method: z.enum(SPLIT_METHODS),
        members: z
          .array(
            z.strictObject({
              karigarId: z.uuid(),
              percent: z.number().min(0).max(100).multipleOf(0.01, "Use at most 2 decimals.").nullish(),
              amount: z.number().min(0).max(99_999_999).multipleOf(0.01, "Use at most 2 decimals.").nullish(),
            }),
          )
          .default([]),
      })
      .optional(),
  })
  .superRefine((receipt, ctx) => {
    const seen = new Set<string>();
    const people = new Set<string>();

    if (receipt.split && (receipt.participants || receipt.splitMethod)) {
      ctx.addIssue({ code: "custom", path: ["split"], message: "Send the split one way: participants or split, not both." });
    }

    if (Boolean(receipt.participants) !== Boolean(receipt.splitMethod)) {
      ctx.addIssue({ code: "custom", path: ["participants"], message: "Send who is paid together with how it is split." });
    }

    receipt.participants?.forEach((participant, index) => {
      if (people.has(participant.karigarId)) {
        ctx.addIssue({ code: "custom", path: ["participants", index, "karigarId"], message: "Listed twice." });
      }

      people.add(participant.karigarId);
    });

    receipt.lines.forEach((line, index) => {
      if (seen.has(line.issueLineId))
        ctx.addIssue({ code: "custom", path: ["lines", index, "good"], message: "Listed twice." });

      seen.add(line.issueLineId);

      if (line.reject > 0 && !line.rejectReason) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", index, "rejectReason"],
          message: "Choose why the pieces were rejected.",
        });
      }
    });
  });

export const reverseSchema = z.strictObject({ reason });

export const reworkUpdateSchema = z.strictObject({
  status: z.enum(["ASSIGNED", "IN_PROGRESS"]),
  assignedToId: z
    .uuid("Choose a karigar.")
    .nullish()
    .transform((value) => value ?? null),
});

export const reworkResolveSchema = z
  .strictObject({
    resolvedOn: businessDate,
    recovered: pieces("recovered pieces"),
    failed: pieces("failed pieces"),
    failedReason: listedReason,
  })
  .superRefine((input, ctx) => {
    if (input.recovered + input.failed === 0) {
      ctx.addIssue({ code: "custom", path: ["recovered"], message: "Enter the pieces recovered or failed." });
    }

    if (input.failed > 0 && !input.failedReason) {
      ctx.addIssue({ code: "custom", path: ["failedReason"], message: "Choose why the pieces failed." });
    }
  });

const listPage = {
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
};

export const issueListQuerySchema = z.object({
  ...listPage,
  lotId: z.uuid().optional(),
  teamId: z.uuid().optional(),
  /** Work issued to one karigar on their own. */
  karigarId: z.uuid().optional(),
  /** "1" = only issues whose rate is still to be set. */
  ratePending: z.enum(["1"]).optional(),
  ...columnQueryFields(ISSUE_COLUMNS),
});

export const reworkListQuerySchema = z.object({
  ...listPage,
  lotId: z.uuid().optional(),
  ...columnQueryFields(REWORK_COLUMNS),
});

export const rejectListQuerySchema = z.object({
  ...listPage,
  lotId: z.uuid().optional(),
  ...columnQueryFields(REJECT_COLUMNS),
});

export const lotSearchSchema = z.object({ search: z.string().trim().max(100).optional() });

export const idParamsSchema = z.object({ id: z.uuid() });

export type IssueInput = z.infer<typeof issueSchema>;

export type ReceiptInput = z.infer<typeof receiptSchema>;

export type ReworkResolveInput = z.infer<typeof reworkResolveSchema>;

export type IssueListQuery = z.infer<typeof issueListQuerySchema> & ColumnQuery;

export type ReworkListQuery = z.infer<typeof reworkListQuerySchema> & ColumnQuery;

export type RejectListQuery = z.infer<typeof rejectListQuerySchema> & ColumnQuery;
