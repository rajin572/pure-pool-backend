import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/sales.controller.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { office, requiredStr, body, params, field } from './shared.js';

const router = Router();
router.get('/contracts', controller.contracts);
router.post('/contracts', office, v.createContract, controller.createContract);
router.post('/contracts/renewals', office, v.createRenewal, controller.createRenewal);
router.get('/contracts/:id', params, controller.contractDetails);
router.patch('/contracts/:id', office, params, v.updateContract, controller.updateContract);
router.get('/contracts/:id/pdf', params, controller.contractPdf);
router.post('/contracts/:id/sign', params, v.signContract, controller.signContract);
router.get('/quotes', controller.quotes);
router.post('/quotes', field, v.quoteRequest, controller.quoteRequest);
router.get('/quotes/:id', params, controller.quoteDetails);
router.get('/quotes/:id/pdf', params, controller.quotePdf);
router.patch('/quotes/:id/price', office, params, v.priceQuote, controller.priceQuote);
router.post('/quotes/:id/send', office, params, controller.sendQuote);
router.post('/quotes/:id/respond', params, v.respondQuote, controller.respondQuote);
router.post('/quotes/:id/reopen', params, controller.reopenQuote);
router.post('/quotes/:id/remind', office, params, controller.remindQuote);
router.post('/quotes/:id/revise', office, params, controller.reviseQuote);
router.post('/quotes/:id/cancel', office, params, v.voidInvoice, controller.cancelQuote);
router.post(
  '/quotes/:id/repair-sign',
  params,
  body({ agree: z.literal(true), signerName: requiredStr }),
  controller.confirmRepairSignature,
);
router.post(
  '/quotes/:id/repair-balance',
  office,
  params,
  v.issueRepairBalance,
  controller.issueRepairBalance,
);
export default router;
