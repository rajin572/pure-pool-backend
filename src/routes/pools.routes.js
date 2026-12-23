import { Router } from 'express';
import * as controller from '../controllers/pools.controller.js';
import { office, field, customerOrOffice, params } from './shared.js';
import { validate, id } from '../middleware/validate.js';
import { z } from 'zod';
import { workflowValidation as v } from '../middleware/workflow-validation.js';

const poolParam = validate(z.object({ poolId: id }), 'params');

const router = Router();
router.get('/documents', controller.documents);
router.post('/documents', office, v.createDocument, controller.createDocument);
router.get('/pools/:poolId/equipment', poolParam, controller.listEquipment);
router.post('/equipment', field, v.addEquipment, controller.addEquipment);
router.patch('/equipment/:id', field, params, v.updateEquipment, controller.updateEquipment);
router.post(
  '/equipment/:id/replace',
  field,
  params,
  v.replaceEquipment,
  controller.replaceEquipment,
);
router.post('/pools', customerOrOffice, v.createPool, controller.createPool);
router.get('/pools', controller.pools);
router.get('/pools/:id', params, controller.poolDetails);
router.get('/pools/:id/water', params, controller.poolWater);
router.patch('/pools/:id', params, v.updatePool, controller.updatePool);
router.put('/pools/:id/visit-slot', params, v.visitSlot, controller.setVisitSlot);
router.post('/pools/:poolId/corrections', field, poolParam, v.correctPool, controller.correctPool);
router.get('/pool-corrections', office, controller.listCorrections);
router.post(
  '/pool-corrections/:id/review',
  office,
  params,
  v.reviewCorrection,
  controller.reviewCorrection,
);
export default router;
