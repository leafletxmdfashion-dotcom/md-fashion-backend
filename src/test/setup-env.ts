import "dotenv/config";

import os from "node:os";
import path from "node:path";

import { afterAll, afterEach, expect } from "vitest";

// Runs before each test file's imports resolve the env module.
process.env.NODE_ENV = "test";
process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.CLIENT_URL = "http://localhost:3000";
process.env.CSRF_SECRET = "test-csrf-secret-test-csrf-secret-0123456789";
process.env.TRUST_PROXY = "false";
process.env.MAIL_TRANSPORT = "outbox";
process.env.MAIL_OUTBOX_DIR = path.join(os.tmpdir(), `garment-test-outbox-${process.pid}`);

// The closed loop must balance after every scenario any test plays out: postings, reversals,
// rate changes, rework, merges, wastage and imports alike.
afterEach(async () => {
  const { reconcile } = await import("../modules/reports/reconciliation");
  const { checks } = await reconcile();
  const broken = checks.filter((check) => !check.ok).map((check) => `${check.key}: ${check.details}`);

  expect(broken, "closed-loop checks after this test").toEqual([]);
});

afterAll(async () => {
  const { prisma } = await import("../db/prisma");
  await prisma.$disconnect();
});
