import { create, ref, state, snap } from './schema.js';

export const Schedule = create(
  'Schedule',
  {
    poolId: ref('Pool', true),
    planId: ref('Plan'),
    contractId: ref('Contract'),
    technicianId: ref('User'),
    frequency: state(['WEEKLY', 'FORTNIGHTLY', 'CUSTOM'], 'WEEKLY'),
    weekDay: { type: Number, min: 0, max: 6 },
    startTime: String,
    serviceMinutes: { type: Number, default: 60 },
    startDate: Date,
    endDate: Date,
    // The plan's visit calendar (copied when the schedule is made): visits per period, spread
    // evenly from `calendarFrom` (the day after installation) to the end of the term.
    calendar: [{ _id: false, fromMonth: Number, toMonth: Number, visits: Number }],
    calendarFrom: Date,
    nextGenerationAt: Date,
    active: { type: Boolean, default: true },
  },
  [
    [{ poolId: 1, active: 1 }, {}],
    [
      { poolId: 1, contractId: 1 },
      {
        unique: true,
        partialFilterExpression: { active: true, contractId: { $type: 'objectId' } },
      },
    ],
  ],
);

export const Visit = create(
  'Visit',
  {
    poolId: ref('Pool', true),
    customerId: ref('User', true),
    technicianId: ref('User'),
    scheduleId: ref('Schedule'),
    quoteId: ref('Quote'),
    serviceRequestId: ref('ServiceRequest'),
    incidentId: ref('Incident'),
    contractId: ref('Contract'),
    type: state(
      ['INSTALLATION', 'MAINTENANCE', 'REPAIR', 'EXTRA', 'EMERGENCY', 'INSPECTION'],
      'MAINTENANCE',
    ),
    status: state(
      [
        'SCHEDULED',
        'ASSIGNED',
        'EN_ROUTE',
        'IN_PROGRESS',
        'SUBMITTED',
        'COMPLETED',
        'CANCELLED',
        'MISSED',
      ],
      'SCHEDULED',
    ),
    // Back-office "New job" categories (display/report grouping; `type` drives business rules).
    category: state(
      [
        'MAINTENANCE',
        'CHEMICAL_TREATMENT',
        'EQUIPMENT_REPAIR',
        'ALGAE_TREATMENT',
        'INSPECTION',
        'CLEANING',
        'INSTALLATION',
        'EMERGENCY',
        'OTHER',
      ],
      undefined,
    ),
    urgency: state(['NORMAL', 'URGENT', 'EMERGENCY'], 'NORMAL'),
    title: String,
    scheduledAt: { type: Date, required: true },
    plannedDurationMinutes: { type: Number, default: 60 },
    enRouteAt: Date,
    startedAt: Date,
    completedAt: Date,
    fieldCompletedAt: Date,
    installationCompletedAt: Date,
    extraVisitEntitlementId: ref('ExtraVisitEntitlement'),
    sequence: { type: Number, default: 0 },
    assignmentSource: state(['PRIMARY', 'MANUAL', 'AUTO'], 'MANUAL'),
    autoAssignAttemptedAt: Date,
    autoAssignReason: String,
    lastStatusAt: Date,
    cancelReason: String,
    cancelReasonCode: state(
      ['CUSTOMER_REQUESTED', 'NO_LONGER_NEEDED', 'RESCHEDULING', 'OTHER'],
      undefined,
    ),
    cancelledAt: Date,
    cancelledFromStatus: String,
    rescheduledFrom: Date,
    // The schedule slot this visit was generated for; it never changes, so a moved visit's old
    // slot is not generated again.
    slotAt: Date,
    // "Could not go ahead": each time the office moves the visit to another technician or time.
    replans: [
      {
        _id: false,
        at: Date,
        by: ref('User'),
        reasonCode: String,
        reason: String,
        fromTechnicianId: ref('User'),
        fromScheduledAt: Date,
      },
    ],
    notes: String,
  },
  [
    [{ technicianId: 1, scheduledAt: 1 }, {}],
    [{ status: 1, scheduledAt: 1 }, {}],
    [
      { scheduleId: 1, scheduledAt: 1 },
      {
        unique: true,
        partialFilterExpression: { scheduleId: { $type: 'objectId' } },
      },
    ],
  ],
);

export const VisitReport = create('VisitReport', {
  visitId: { ...ref('Visit', true), unique: true },
  poolId: ref('Pool', true),
  technicianId: ref('User', true),
  status: state(['DRAFT', 'TO_CHECK', 'SENT_BACK', 'APPROVED'], 'DRAFT'),
  version: { type: Number, default: 1 },
  waterReadings: [{ name: String, value: Number, unit: String }],
  beforePhotos: [{ url: String, uploadedAt: Date }],
  afterPhotos: [{ url: String, uploadedAt: Date }],
  checklist: [{ task: String, done: Boolean }],
  chemicals: [
    {
      catalogItemId: ref('CatalogItem'),
      name: String,
      quantity: Number,
      unit: String,
      reason: String,
      allowanceQuantity: Number,
      excessReviewStatus: {
        type: String,
        enum: ['INCLUDED', 'PENDING_REVIEW', 'APPROVED', 'WAIVED'],
        default: 'INCLUDED',
      },
    },
  ],
  parts: [
    {
      catalogItemId: ref('CatalogItem'),
      name: String,
      quantity: Number,
      unit: String,
      quoteId: ref('Quote'),
      quoteRequired: { type: Boolean, default: true },
    },
  ],
  equipmentChanges: [snap],
  customerNotes: String,
  recommendation: String,
  internalNotes: String,
  // Automatic review flags (low chlorine, few photos, very short visit, copied readings).
  flags: [{ code: String, severity: String, message: String }],
  durationMinutes: Number,
  submittedAt: Date,
  returnReason: String,
  // Send back form: what needs sorting.
  returnIssues: [
    {
      type: String,
      enum: [
        'NOT_ENOUGH_PHOTOS',
        'READINGS_WRONG',
        'WORK_NOT_FINISHED',
        'VISIT_TOO_SHORT',
        'OTHER',
      ],
    },
  ],
  approvedBy: ref('User'),
  approvedAt: Date,
  history: [{ at: Date, by: ref('User'), action: String, note: String, snapshot: snap }],
});
