import * as service from '../services/billing.service.js';
import { createController, createFileController } from '../utils/controller.js';

export const invoices = createController(service.invoices);

export const invoiceSummary = createController(service.invoiceSummary);

export const nextInvoiceNumber = createController(service.nextInvoiceNumber);

export const invoiceDetails = createController(service.invoiceDetails);

export const invoicePdf = createFileController(service.invoicePdf);

export const createInvoice = createController(service.createInvoice);

export const issueInvoice = createController(service.issueInvoice);

export const sendReminder = createController(service.sendReminder);

export const voidInvoice = createController(service.voidInvoice);

export const recordManualPayment = createController(service.recordManualPayment);

export const checkout = createController(service.checkout);

export const stripeWebhook = createController(service.stripeWebhook);

export const pendingCharges = createController(service.pendingCharges);
export const createPendingCharge = createController(service.createPendingCharge);

export const reviewPendingCharge = createController(service.reviewPendingCharge);

export const invoicePendingCharge = createController(service.invoicePendingCharge);

export const complimentaryVisitStatus = createController(service.complimentaryVisitStatus);

export const recordExtraVisitEntitlement = createController(service.recordExtraVisitEntitlement);
