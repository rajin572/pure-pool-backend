import * as service from '../services/inventory.service.js';
import { createController } from '../utils/controller.js';

export const listStockItems = createController(service.listStockItems);

export const createStockItem = createController(service.createStockItem);

export const updateStockItem = createController(service.updateStockItem);

export const addStockMovement = createController(service.addStockMovement);

export const listStockMovements = createController(service.listStockMovements);

export const costSummary = createController(service.costSummary);
