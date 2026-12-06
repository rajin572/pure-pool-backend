import * as service from '../services/catalog.service.js';
import { createController } from '../utils/controller.js';

export const catalog = (kind) => createController(service.catalog(kind));

export const fieldCatalog = createController(service.fieldCatalog);

export const listWaterRanges = createController(service.listWaterRanges);

export const createCatalog = createController(service.createCatalog);

export const updateCatalog = createController(service.updateCatalog);

export const deleteCatalog = createController(service.deleteCatalog);

export const reorderCatalog = createController(service.reorderCatalog);

export const listPlans = createController(service.listPlans);

export const createPlan = createController(service.createPlan);

export const updatePlan = createController(service.updatePlan);
