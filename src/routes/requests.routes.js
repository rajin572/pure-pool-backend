import { Router } from 'express';
import * as controller from '../controllers/requests.controller.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { office, field, params } from './shared.js';
import { authorize } from '../middleware/auth.js';

const router = Router();
router.get('/incidents', controller.incidents);
router.post('/incidents', field, v.reportIncident, controller.reportIncident);
router.get('/incidents/:id', params, controller.incidentDetails);
router.patch('/incidents/:id', office, params, v.updateIncident, controller.updateIncident);
router.post(
  '/incidents/:id/dispatch',
  office,
  params,
  v.dispatchIncident,
  controller.dispatchIncident,
);
router.get('/service-requests', controller.requests);
router.post('/service-requests', v.createRequest, controller.createRequest);
router.get('/service-requests/:id', params, controller.requestDetails);
router.post(
  '/service-requests/:id/assign',
  office,
  params,
  v.assignRequest,
  controller.assignRequest,
);
router.post(
  '/service-requests/:id/unassign',
  office,
  params,
  v.cancelRequest,
  controller.unassignRequest,
);
router.patch(
  '/service-requests/:id/status',
  office,
  params,
  v.updateRequest,
  controller.updateRequest,
);
router.post(
  '/service-requests/:id/cancel',
  authorize('CUSTOMER'),
  params,
  v.cancelRequest,
  controller.cancelMyRequest,
);
export default router;
