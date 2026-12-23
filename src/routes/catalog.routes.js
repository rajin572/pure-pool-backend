import { Router } from 'express';
import * as controller from '../controllers/catalog.controller.js';
import * as inventory from '../controllers/inventory.controller.js';
import { office, field, params } from './shared.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';

const router = Router();
router.get('/catalog', controller.catalog());
router.get('/catalog/field', field, controller.fieldCatalog);
router.get('/water-ranges', controller.listWaterRanges);
router.post('/catalog', office, v.createCatalog, controller.createCatalog);
router.put('/catalog/order', office, v.reorderCatalog, controller.reorderCatalog);
router.patch('/catalog/:id', office, params, v.updateCatalog, controller.updateCatalog);
router.delete('/catalog/:id', office, params, controller.deleteCatalog);
router.get('/plans', controller.listPlans);
router.post('/plans', office, v.createPlan, controller.createPlan);
router.patch('/plans/:id', office, params, v.updatePlan, controller.updatePlan);
// Inventory and costs (Prices and services > Inventory / Costs).
router.get('/stock-items', office, inventory.listStockItems);
router.post('/stock-items', office, v.createStockItem, inventory.createStockItem);
router.patch('/stock-items/:id', office, params, v.updateStockItem, inventory.updateStockItem);
router.post(
  '/stock-items/:id/movements',
  office,
  params,
  v.stockMovement,
  inventory.addStockMovement,
);
router.get('/stock-movements', office, inventory.listStockMovements);
router.get('/costs/summary', office, inventory.costSummary);
export default router;
