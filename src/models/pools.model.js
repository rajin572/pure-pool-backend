import { create, ref, str, state, Schema } from './schema.js';

export const Property = create(
  'Property',
  {
    customerId: ref('User', true),
    name: str(true),
    address: str(true),
    city: str(),
    postalCode: str(),
    location: { lat: Number, lng: Number },
    contacts: [{ userId: ref('User'), name: String, email: String, permission: String }],
  },
  [[{ customerId: 1 }, {}]],
);

export const Pool = create(
  'Pool',
  {
    customerId: ref('User', true),
    propertyId: ref('Property', true),
    name: str(true),
    poolType: str(),
    shape: str(),
    length: Number,
    width: Number,
    depth: Number,
    maxDepth: Number,
    volumeM3: Number,
    waterType: str(),
    equipmentNotes: String,
    photos: [String],
    status: state(['DRAFT', 'PENDING_VERIFICATION', 'VERIFIED', 'ACTIVE', 'ARCHIVED'], 'DRAFT'),
    onboardingStatus: state(
      ['DRAFT', 'PENDING_REVIEW', 'APPROVED', 'QUOTED', 'CONTRACTED', 'ACTIVE'],
      'DRAFT',
    ),
    primaryTechnicianId: ref('User'),
    preferredVisitWeekDay: { type: Number, min: 0, max: 6 },
    preferredVisitTime: { type: String, default: '09:00' },
    scheduleId: ref('Schedule'),
    maintenanceActive: { type: Boolean, default: false },
    maintenanceStartAt: Date,
    maintenanceEndAt: Date,
    installationCompletedAt: Date,
    paymentConfirmedAt: Date,
    installationVisitId: ref('Visit'),
    correctedByTechnician: { type: Boolean, default: false },
    notes: String,
    accessInstructions: String,
    locationNotes: String,
    surfaceType: String,
  },
  [[{ customerId: 1, propertyId: 1 }, {}]],
);

export const Equipment = create('Equipment', {
  poolId: ref('Pool', true),
  type: str(true),
  brand: str(),
  model: str(),
  serialNumber: str(),
  installedAt: Date,
  warrantyEndsAt: Date,
  status: state(['ACTIVE', 'REPAIR_NEEDED', 'REPLACED', 'REMOVED'], 'ACTIVE'),
  // Customer page > Pools > Equipment "Condition" column.
  condition: state(['GOOD', 'AGEING', 'POOR'], 'GOOD'),
  manualDocumentId: ref('Document'),
  replacedFromId: ref('Equipment'),
  replacedAt: Date,
  addedByVisitId: ref('Visit'),
  // A machine sold with a plan (ozone generator, pH pump): listed when the plan is paid, completed
  // by the installer (model, serial number); its warranty starts with the installation.
  contractId: ref('Contract'),
  stockItemId: ref('StockItem'),
  notes: String,
});

export const PoolCorrection = create('PoolCorrection', {
  poolId: ref('Pool', true),
  visitId: ref('Visit'),
  technicianId: ref('User'),
  requestedBy: ref('User'),
  source: state(['TECHNICIAN', 'CUSTOMER', 'OFFICE'], 'TECHNICIAN'),
  changes: [
    {
      field: String,
      oldValue: Schema.Types.Mixed,
      newValue: Schema.Types.Mixed,
    },
  ],
  commercialReviewRequired: { type: Boolean, default: false },
  currentContractPricingUnchanged: { type: Boolean, default: true },
  status: state(['APPLIED', 'REVIEW_REQUIRED', 'APPROVED', 'REJECTED'], 'APPLIED'),
  reviewedBy: ref('User'),
  reviewedAt: Date,
  reviewNote: String,
});

export const Document = create(
  'Document',
  {
    customerId: ref('User'),
    poolId: ref('Pool'),
    equipmentId: ref('Equipment'),
    contractId: ref('Contract'),
    visitId: ref('Visit'),
    kind: state(
      ['MANUAL', 'WARRANTY', 'CERTIFICATE', 'REPORT', 'CONTRACT', 'INVOICE', 'OTHER'],
      'OTHER',
    ),
    title: str(true),
    url: str(true),
    mimeType: str(),
    version: { type: Number, default: 1 },
    uploadedBy: ref('User'),
    visibility: state(['CUSTOMER', 'INTERNAL'], 'CUSTOMER'),
  },
  [[{ customerId: 1, poolId: 1 }, {}]],
);
