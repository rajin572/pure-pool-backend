import { create, ref, state, str } from './schema.js';

export const ServiceRequest = create(
  'ServiceRequest',
  {
    number: { ...str(), unique: true, sparse: true },
    customerId: ref('User', true),
    poolId: ref('Pool', true),
    createdBy: ref('User', true),
    kind: state(
      ['EQUIPMENT', 'WATER_QUALITY', 'CLEANING', 'EMERGENCY', 'INSPECTION', 'OTHER'],
      'OTHER',
    ),
    urgency: state(['LOW', 'NORMAL', 'HIGH', 'URGENT', 'EMERGENCY'], 'NORMAL'),
    description: str(true),
    attachments: [String],
    status: state(['NEW', 'ASSIGNED', 'IN_PROGRESS', 'DONE', 'CANCELLED'], 'NEW'),
    technicianId: ref('User'),
    visitId: ref('Visit'),
    resolvedAt: Date,
    assignedBy: ref('User'),
    assignedAt: Date,
    cancelReason: String,
  },
  [
    [{ poolId: 1, status: 1 }, {}],
    [{ status: 1, createdAt: -1 }, {}],
  ],
);

export const Incident = create(
  'Incident',
  {
    poolId: ref('Pool', true),
    customerId: ref('User'),
    serviceRequestId: ref('ServiceRequest'),
    visitId: ref('Visit'),
    reportedBy: ref('User', true),
    number: { ...str(), unique: true, sparse: true },
    title: str(),
    type: str(),
    description: str(true),
    attachments: [String],
    severity: state(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], 'MEDIUM'),
    status: state(['OPEN', 'ACKNOWLEDGED', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED'], 'OPEN'),
    assigneeId: ref('User'),
    acknowledgedAt: Date,
    resolvedAt: Date,
    resolutionNote: String,
  },
  [[{ status: 1, severity: 1 }, {}]],
);

// Warranty tab (client 23 Dec 2026): anyone (customer, technician, installer, office) reports a
// machine fault with photos; the office handles it. The warranty is 3 years from installation.
export const WarrantyClaim = create(
  'WarrantyClaim',
  {
    number: { ...str(), unique: true, sparse: true },
    poolId: ref('Pool', true),
    customerId: ref('User', true),
    equipmentId: ref('Equipment'),
    // Copied from the machine when the claim is opened (or typed when it is not registered).
    machine: str(),
    model: str(),
    serialNumber: str(),
    installedAt: Date,
    warrantyEndsAt: Date,
    withinWarranty: { type: Boolean, default: null },
    description: str(true),
    photos: [String],
    status: state(['OPEN', 'IN_REVIEW', 'APPROVED', 'REJECTED', 'RESOLVED'], 'OPEN'),
    openedBy: ref('User', true),
    openedByRole: String,
    visitId: ref('Visit'),
    resolution: String,
    resolvedAt: Date,
    events: [
      {
        _id: false,
        type: { type: String },
        status: String,
        at: Date,
        by: ref('User'),
        note: String,
      },
    ],
  },
  [
    [{ status: 1, createdAt: -1 }, {}],
    [{ poolId: 1, createdAt: -1 }, {}],
    [{ customerId: 1, createdAt: -1 }, {}],
  ],
);
