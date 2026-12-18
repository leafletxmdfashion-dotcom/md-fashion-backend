import { Router } from "express";

import { requireAuth } from "../auth/auth.middleware";
import { requirePermission } from "../permissions/permission.middleware";
import { registerCorrection } from "../corrections/registry";
import { fabricController } from "./fabric.controller";
import { inwardCorrection } from "./inward.corrections";

export function fabricRoutes(): Router {
  const router = Router();
  router.use(requireAuth);
  registerCorrection(inwardCorrection);

  const view = requirePermission("fabric.view");

  router.get("/", view, fabricController.list);
  router.post("/", requirePermission("fabric.manage"), fabricController.create);

  router.get("/options", view, fabricController.options);
  router.get("/movements", view, fabricController.movements);
  router.get("/movements/export", view, fabricController.exportMovements);

  router.get("/inwards", view, fabricController.inwards);
  router.get("/inwards/export", view, fabricController.exportInwards);
  router.get("/inwards/suppliers", view, fabricController.suppliers);
  router.post("/inwards", requirePermission("fabric.inward"), fabricController.createInward);
  router.get("/inwards/:id", view, fabricController.inward);
  // Edit & delete: fabric.reverse, or "Fix own entries" for the person who entered it (checked inside).
  router.patch("/inwards/:id", fabricController.editInward);
  router.delete("/inwards/:id", fabricController.deleteInward);
  router.post("/inwards/:id/reverse", requirePermission("fabric.reverse"), fabricController.reverseInward);
  // The bill of fabric received before it: a price, so it needs See prices & costs too.
  router.post(
    "/inwards/:id/bill",
    requirePermission("fabric.inward"),
    requirePermission("costing.view"),
    fabricController.addBill,
  );

  router.get("/:id", view, fabricController.get);
  router.get("/:id/overview", view, fabricController.overview);
  router.put("/:id", requirePermission("fabric.manage"), fabricController.update);
  router.post("/:id/adjustments", requirePermission("fabric.adjust"), fabricController.adjust);

  return router;
}
