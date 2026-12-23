import * as service from '../services/sales.service.js';
import { createController, createFileController } from '../utils/controller.js';

export const quotes = createController(service.quotes);

export const quoteDetails = createController(service.quoteDetails);

export const quotePdf = createFileController(service.quotePdf);

export const quoteRequest = createController(service.quoteRequest);

export const priceQuote = createController(service.priceQuote);

export const sendQuote = createController(service.sendQuote);

export const respondQuote = createController(service.respondQuote);

export const reopenQuote = createController(service.reopenQuote);

export const remindQuote = createController(service.remindQuote);

export const reviseQuote = createController(service.reviseQuote);

export const cancelQuote = createController(service.cancelQuote);

export const confirmRepairSignature = createController(service.confirmRepairSignature);

export const issueRepairBalance = createController(service.issueRepairBalance);

export const contracts = createController(service.contracts);

export const contractDetails = createController(service.contractDetails);

export const contractPdf = createFileController(service.contractPdf);

export const createContract = createController(service.createContract);

export const updateContract = createController(service.updateContract);

export const signContract = createController(service.signContract);

export const createRenewal = createController(service.createRenewal);

export const shareQuote = createController(service.shareQuote);

export const sharedQuoteDetails = createController(service.sharedQuoteDetails);

export const sharedQuotePdf = createFileController(service.sharedQuotePdf);
