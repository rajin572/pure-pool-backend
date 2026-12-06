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
