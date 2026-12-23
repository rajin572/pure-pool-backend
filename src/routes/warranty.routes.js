import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/warranty.controller.js';
import { assetUrl, id } from '../middleware/validate.js';
import { requiredStr, body, params, office } from './shared.js';

const router = Router();
// Warranty tab (client 23 Dec 2026): any signed-in role may open a claim on a pool it can see.
router.get('/warranty-claims', controller.claims);
router.post(
  '/warranty-claims',
  body({
    poolId: id,
    equipmentId: id.optional(),
    machine: z.string().trim().max(120).optional(),
    model: z.string().trim().max(120).optional(),
    serialNumber: z.string().trim().max(120).optional(),
    description: requiredStr.max(4000),
    photos: z.array(assetUrl).max(8).optional(),
  }),
  controller.createClaim,
);
router.get('/warranty-claims/:id', params, controller.claimDetails);
router.patch(
  '/warranty-claims/:id',
  office,
  params,
  body({
    status: z.enum(['IN_REVIEW', 'APPROVED', 'REJECTED', 'RESOLVED']).optional(),
    note: z.string().max(2000).optional(),
    resolution: z.string().max(2000).optional(),
    visitId: id.nullable().optional(),
  }),
  controller.updateClaim,
);
export default router;
