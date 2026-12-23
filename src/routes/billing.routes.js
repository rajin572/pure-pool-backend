import { Router } from 'express';
import * as controller from '../controllers/billing.controller.js';
import { office, params } from './shared.js';
import { validate, id } from '../middleware/validate.js';
import { z } from 'zod';
import { workflowValidation as v } from '../middleware/workflow-validation.js';

const router = Router();
router.post(
  '/visits/:id/complimentary-entitlement',
  office,
  params,
  controller.recordExtraVisitEntitlement,
);
router.get(
  '/pools/:poolId/extra-visit-entitlements',
  validate(z.object({ poolId: id }), 'params'),
  controller.complimentaryVisitStatus,
);
router.get('/pending-charges', office, controller.pendingCharges);
router.post('/pending-charges', office, v.createCharge, controller.createPendingCharge);
router.post(
  '/pending-charges/:id/review',
  office,
  params,
  v.reviewCharge,
  controller.reviewPendingCharge,
);
router.post(
  '/pending-charges/:id/invoice',
  office,
  params,
  v.invoiceCharge,
  controller.invoicePendingCharge,
);
router.get('/invoices', controller.invoices);
router.get('/invoices/summary', office, controller.invoiceSummary);
router.get('/invoices/next-number', office, controller.nextInvoiceNumber);
router.post('/invoices', office, v.createInvoice, controller.createInvoice);
router.get('/invoices/:id', params, controller.invoiceDetails);
router.get('/invoices/:id/pdf', params, controller.invoicePdf);
router.post('/invoices/:id/issue', office, params, controller.issueInvoice);
router.post('/invoices/:id/remind', office, params, controller.sendReminder);
router.post('/invoices/:id/void', office, params, v.voidInvoice, controller.voidInvoice);
router.post('/invoices/:id/manual-payment', office, params, controller.recordManualPayment);
router.post('/invoices/:id/payment-intent', params, controller.checkout);
export default router;
