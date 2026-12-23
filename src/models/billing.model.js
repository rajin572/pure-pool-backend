import { create, str, ref, state, money, O } from './schema.js';

export const Invoice = create(
  'Invoice',
  {
    number: { ...str(true), unique: true },
    customerId: ref('User', true),
    poolId: ref('Pool'),
    contractId: ref('Contract'),
    quoteId: ref('Quote'),
    kind: state(
      [
        'INSTALLATION',
        'REPAIR',
        'REPAIR_DEPOSIT',
        'REPAIR_BALANCE',
        'EXTRA',
        'RENEWAL',
        'INSTALMENT',
        'MANUAL',
      ],
      'MANUAL',
    ),
    status: state(['DRAFT', 'ISSUED', 'PAID', 'VOID'], 'DRAFT'),
    lineItems: [
      {
        description: String,
        details: String,
        quantity: Number,
        unitPrice: Number,
        discountPercent: Number,
        discount: Number,
        catalogItemId: { type: O, ref: 'CatalogItem' },
        total: Number,
      },
    ],
    subtotal: money,
    taxAmount: money,
    total: money,
    currency: { type: String, default: 'EUR' },
    issuedAt: Date,
    dueAt: Date,
    paidAt: Date,
    billingCycle: state(['ONE_TIME', 'ANNUAL', 'MONTHLY'], 'ONE_TIME'),
    nextBillingAt: Date,
    installment: state(['FULL', 'DEPOSIT', 'BALANCE'], 'FULL'),
    // A plan paid in instalments: "payment 2 of 6".
    instalmentNumber: Number,
    instalmentCount: Number,
    paymentProviderRef: String,
    paidAmount: money,
    notes: String,
    pendingChargeId: ref('PendingCharge'),
    viewedAt: Date,
    lastReminderAt: Date,
    reminderCount: { type: Number, default: 0 },
    overdueNotifiedAt: Date,
    // Payment history timeline shown on the invoice page.
    events: [{ type: { type: String }, at: Date, by: ref('User'), note: String }],
  },
  [
    [{ customerId: 1, status: 1 }, {}],
    [{ status: 1, dueAt: 1 }, {}],
  ],
);

export const Payment = create('Payment', {
  invoiceId: ref('Invoice', true),
  customerId: ref('User', true),
  provider: state(['STRIPE', 'MANUAL'], 'STRIPE'),
  providerEventId: { ...str(), unique: true, sparse: true },
  providerIntentId: { ...str(), unique: true, sparse: true },
  amount: money,
  currency: String,
  status: state(['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'], 'PENDING'),
  receivedAt: Date,
  recordedBy: ref('User'),
});

export const ExtraVisitEntitlement = create(
  'ExtraVisitEntitlement',
  {
    poolId: ref('Pool', true),
    contractId: ref('Contract', true),
    contractYear: { type: Number, min: 1, default: 1 },
    freeVisitsAllowed: { type: Number, min: 0, default: 0 },
    freeVisitsUsed: { type: Number, min: 0, default: 0 },
    consumedVisitIds: [ref('Visit')],
  },
  [[{ poolId: 1, contractId: 1, contractYear: 1 }, { unique: true }]],
);

export const PendingCharge = create(
  'PendingCharge',
  {
    poolId: ref('Pool', true),
    visitId: ref('Visit'),
    reportId: ref('VisitReport'),
    contractId: ref('Contract'),
    // Added by the office (client 23 Dec 2026): an extra service the customer asked for, linked to
    // its service request and/or the visit that did it.
    requestId: ref('ServiceRequest'),
    kind: state(['CHEMICAL_EXCESS', 'EXTRA_VISIT', 'SERVICE', 'OTHER'], 'OTHER'),
    status: state(
      ['PENDING_REVIEW', 'APPROVED_FOR_QUOTE', 'WAIVED', 'QUOTED', 'INVOICED'],
      'PENDING_REVIEW',
    ),
    quantity: Number,
    amount: { type: Number, min: 0 },
    allowance: Number,
    unit: String,
    reason: String,
    description: String,
    unitPrice: { type: Number, min: 0 },
    catalogItemId: ref('CatalogItem'),
    createdBy: ref('User'),
    evidence: [String],
    reviewedBy: ref('User'),
    reviewedAt: Date,
    quoteId: ref('Quote'),
    invoiceId: ref('Invoice'),
    notes: String,
  },
  [
    [{ poolId: 1, status: 1 }, {}],
    [{ requestId: 1 }, { sparse: true }],
  ],
);
