import mongoose from 'mongoose';
import { Invoice, Payment } from '../models/index.js';
import { AppError } from '../errors/app-error.js';
import { activatePaidService } from './activation.service.js';

// Payment and invoice settlement commit together. Activation is retryable after commit.
export async function settleInvoice(invoiceId, { intent, actorId } = {}) {
  let invoice;
  await mongoose.connection.transaction(async (session) => {
    invoice = await Invoice.findById(invoiceId).session(session);
    if (!invoice) throw new AppError(404, 'Invoice not found');
    if (
      intent &&
      (intent.currency.toUpperCase() !== invoice.currency.toUpperCase() ||
        intent.amount_received !== Math.round(invoice.total * 100))
    )
      throw new AppError(409, 'Payment amount/currency mismatch');
    if (invoice.status === 'PAID') return;
    if (invoice.status !== 'ISSUED') throw new AppError(409, 'Invoice not payable');
    const filter = intent
      ? { providerIntentId: intent.id }
      : { invoiceId: invoice.id, provider: 'MANUAL' };
    await Payment.findOneAndUpdate(
      filter,
      {
        $set: {
          invoiceId: invoice.id,
          customerId: invoice.customerId,
          provider: intent ? 'STRIPE' : 'MANUAL',
          amount: invoice.total,
          currency: invoice.currency,
          status: 'SUCCEEDED',
          receivedAt: new Date(),
          ...(actorId ? { recordedBy: actorId } : {}),
        },
      },
      { upsert: true, session, runValidators: true },
    );
    invoice.status = 'PAID';
    invoice.paidAt = new Date();
    invoice.paidAmount = invoice.total;
    await invoice.save({ session });
  });
  await activatePaidService(invoice);
  return invoice;
}
