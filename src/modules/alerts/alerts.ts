import { Router, type RequestHandler } from "express";

import { prisma } from "../../db/prisma";
import { actorOf } from "../../lib/request";
import { requireAuth } from "../auth/auth.middleware";
import { dashboardService } from "../dashboard/dashboard";
import { reconcile } from "../reports/reconciliation";

// The header bell: work waiting on someone, each shown only to people who may see that area.

export function alertRoutes(): Router {
  const router = Router();

  router.use(requireAuth);

  router.get("/", (async (req, res) => {
    const actor = actorOf(req);
    const has = (permission: Parameters<typeof actor.user.permissions.has>[0]) =>
      actor.user.permissions.has(permission);
    const [waiting, [low], checks] = await Promise.all([
      dashboardService.waiting({
        stitching: has("stitching.view"),
        packing: has("packing.view"),
        fabric: has("fabric.view"),
      }),
      prisma.$queryRaw<{ count: number }[]>`
        SELECT count(*)::int AS count FROM fabrics f JOIN fabric_stock s ON s.fabric_id = f.id
        WHERE f.low_stock_threshold > 0 AND s.balance <= f.low_stock_threshold`,
      // Only for people who see costs: the checks include money.
      has("costing.view") ? reconcile() : null,
    ]);
    const outOfStep = checks?.checks.filter((check) => !check.ok).length ?? 0;
    const items = [
      outOfStep > 0 && {
        key: "closed-loop",
        label: "Closed-loop checks out of step",
        count: outOfStep,
        href: "/reports?report=closed-loop-checks",
      },
      (waiting.stitchingRates?.issues ?? 0) > 0 && {
        key: "stitching-rates",
        label: "Stitching issues need a rate",
        count: waiting.stitchingRates!.issues,
        href: "/stitching?ratePending=1",
      },
      (waiting.packingRates?.entries ?? 0) > 0 && {
        key: "packing-rates",
        label: "Packing entries need a rate",
        count: waiting.packingRates!.entries,
        href: "/packing?tab=entries&ratePending=1",
      },
      (waiting.fabricBills?.purchases ?? 0) > 0 && {
        key: "fabric-bills",
        label: "Fabric waiting for its bill",
        count: waiting.fabricBills!.purchases,
        href: "/fabric/purchases?billStatus=PENDING",
      },
      has("fabric.view") &&
        low!.count > 0 && {
          key: "low-fabric",
          label: "Fabrics low on stock",
          count: low!.count,
          href: "/fabric/ledger",
        },
    ].filter(Boolean);

    res.json({ success: true, data: { items } });
  }) satisfies RequestHandler);

  return router;
}
