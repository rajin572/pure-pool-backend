import { z } from 'zod';
import { id, validate, assetUrl } from './validate.js';

const text = z.string().trim().min(1),
  date = z.iso.datetime({ offset: true });
const dateOrDay = z.union([date, z.iso.date()]);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const money = z.number().finite().nonnegative(),
  positive = z.number().finite().positive();
const location = z
  .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
  .strict();
const items = z
  .array(
    z
      .object({
        description: text,
        details: z.string().max(500).optional(),
        quantity: positive,
        unitPrice: money,
        discountPercent: z.number().min(0).max(100).optional(),
        catalogItemId: id.optional(),
      })
      .strict(),
  )
  .min(1)
  .max(100);
const photo = z.object({ url: assetUrl, uploadedAt: date.optional() }).strict();
const reportFields = {
  waterReadings: z
    .array(
      z.object({ name: text, value: z.number().finite(), unit: z.string().optional() }).strict(),
    )
    .max(50)
    .optional(),
  checklist: z
    .array(z.object({ task: text, done: z.boolean() }).strict())
    .max(100)
    .optional(),
  chemicals: z
    .array(
      z
        .object({
          catalogItemId: id.optional(),
          name: text,
          quantity: money,
          unit: text,
          reason: z.string().optional(),
        })
        .strict(),
    )
    .max(50)
    .optional(),
  parts: z
    .array(
      z
        .object({
          catalogItemId: id.optional(),
          name: text,
          quantity: positive,
          unit: text,
          quoteId: id.optional(),
          quoteRequired: z.literal(true).optional(),
        })
        .strict(),
    )
    .max(50)
    .optional(),
  equipmentChanges: z.array(z.record(z.string(), z.unknown())).max(30).optional(),
  customerNotes: z.string().max(8000).optional(),
  recommendation: z.string().trim().max(2000).optional(),
  internalNotes: z.string().max(8000).optional(),
};
const report = {
  ...reportFields,
  beforePhotos: z.array(photo).min(1).max(20),
  afterPhotos: z.array(photo).min(1).max(20),
};
const draftReport = {
  ...reportFields,
  beforePhotos: z.array(photo).max(20).optional(),
  afterPhotos: z.array(photo).max(20).optional(),
};
const review = { approve: z.boolean(), reason: z.string().max(3000).optional() };
const tech = {
  // Installer: installation jobs only; technician: the regular visits (client 23 Dec 2026).
  kind: z.enum(['TECHNICIAN', 'INSTALLER']).optional(),
  jobTitle: z.string().max(120).optional(),
  specialties: z.array(text).max(50).optional(),
  area: z.string().optional(),
  notes: z.string().max(4000).optional(),
  startDate: dateOrDay.optional(),
  dailyCapacity: z.number().int().min(1).max(30).optional(),
  workingDays: z.array(z.number().int().min(0).max(6)).max(7).optional(),
  shiftStart: time.optional(),
  shiftEnd: time.optional(),
  baseLocation: location.optional(),
};
// Pool attribute values shared by onboarding, pool edits and technician/customer corrections.
const POOL_TYPES = ['RESIDENTIAL', 'COMMERCIAL', 'UNKNOWN'];
const WATER_TYPES = ['SALTWATER', 'CHLORINE', 'BROMINE', 'UNKNOWN', 'OTHER'];
const SURFACE_TYPES = ['TILE', 'LINER_VINYL', 'POLYESTER_FIBREGLASS', 'UNKNOWN', 'OTHER'];
const POOL_SHAPES = [
  'RECTANGULAR',
  'SQUARE',
  'CIRCULAR',
  'OVAL',
  'KIDNEY_CURVED',
  'L_SHAPED',
  'INFINITY_1_SIDE',
  'INFINITY_2_SIDE',
  'INFINITY_3_SIDE',
  'SPECIAL_LAGOON',
];
const poolEnum = {
  poolType: z.enum(POOL_TYPES).optional(),
  shape: z.enum(POOL_SHAPES).optional(),
  waterType: z.enum(WATER_TYPES).optional(),
  surfaceType: z.enum(SURFACE_TYPES).optional(),
};
const pool = {
  name: text.optional(),
  ...poolEnum,
  length: money.optional(),
  width: money.optional(),
  depth: money.optional(),
  maxDepth: money.optional(),
  volumeM3: money.optional(),
  photos: z.array(assetUrl).max(50).optional(),
  notes: z.string().max(8000).optional(),
  equipmentNotes: z.string().max(8000).optional(),
  accessInstructions: z.string().max(4000).optional(),
  locationNotes: z.string().max(4000).optional(),
  preferredVisitWeekDay: z.number().int().min(0).max(6).optional(),
  preferredVisitTime: time.optional(),
};
const equipment = {
  type: text,
  brand: z.string().max(120).optional(),
  model: z.string().max(120).optional(),
  serialNumber: z.string().max(120).optional(),
  installedAt: dateOrDay.optional(),
  warrantyEndsAt: dateOrDay.optional(),
  warrantyYears: z.number().min(0).max(30).optional(),
  condition: z.enum(['GOOD', 'AGEING', 'POOR']).optional(),
  notes: z.string().max(4000).optional(),
};
const catalogItem = {
  name: text.max(160),
  category: z.string().max(80).optional(),
  sku: z.string().max(80).optional(),
  unit: z.string().max(20).optional(),
  unitPrice: money.optional(),
  costPrice: money.optional(),
  defaultQuantity: money.optional(),
  minValue: z.number().finite().optional(),
  goodFrom: z.number().finite().optional(),
  goodTo: z.number().finite().optional(),
  maxValue: z.number().finite().optional(),
  sortOrder: z.number().int().min(0).optional(),
  active: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
};
const plan = {
  name: text.max(80),
  description: z.string().max(1000).optional(),
  annualPrice: money,
  instalmentPrice: money.optional(),
  visitFrequency: z.enum(['WEEKLY', 'FORTNIGHTLY']).optional(),
  visitsPerYear: z.number().int().min(0).max(366).optional(),
  priorityResponse: z.boolean().optional(),
  inclusions: z.array(text.max(200)).max(50).optional(),
  taxRate: z.number().min(0).max(100).optional(),
  active: z.boolean().optional(),
  tagline: z.string().max(120).optional(),
  visitCalendar: z
    .array(
      z
        .object({
          period: text.max(60),
          visits: z.number().int().min(0).max(366),
          fromMonth: z.number().int().min(1).max(12).optional(),
          toMonth: z.number().int().min(1).max(12).optional(),
        })
        .strict(),
    )
    .max(12)
    .optional(),
  extraClauses: z
    .array(z.object({ title: text.max(120), text: text.max(3000) }).strict())
    .max(10)
    .optional(),
  costPrice: money.optional(),
  equipment: z
    .array(z.object({ stockItemId: id, quantity: positive }).strict())
    .max(20)
    .optional(),
};
const optional = (shape) =>
  Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, v.optional()]));

const shapes = {
  createConversation: {
    kind: z.enum(['DIRECT', 'GROUP', 'CUSTOMER_SUPPORT', 'AI_SUPPORT']).default('DIRECT'),
    name: z.string().max(150).optional(),
    participants: z.array(id).max(100).optional(),
  },
  updateConversation: {
    name: z.string().max(150).optional(),
    status: z.enum(['OPEN', 'CLOSED']).optional(),
    addParticipants: z.array(id).max(100).optional(),
    removeParticipants: z.array(id).max(100).optional(),
  },
  quoteRequest: {
    poolId: id,
    kind: z.enum(['INSTALLATION', 'REPAIR', 'EXTRA', 'OTHER']).optional(),
    category: z
      .enum([
        'EQUIPMENT_FAILURE',
        'WORN_PART',
        'LEAK',
        'STRUCTURAL_DAMAGE',
        'UPGRADE_RECOMMENDED',
        'INSTALLATION',
        'OTHER',
      ])
      .optional(),
    title: z.string().max(200).optional(),
    affectedEquipment: z.string().max(200).optional(),
    affectedEquipmentId: id.optional(),
    replacementPart: z.string().max(200).optional(),
    replacementPartId: id.optional(),
    partQuantity: positive.optional(),
    labourHours: money.max(200).optional(),
    urgency: z.enum(['CAN_WAIT', 'DO_SOON', 'DOING_NOW']).optional(),
    photos: z.array(assetUrl).max(10).optional(),
    customerNote: z.string().max(4000).optional(),
    officeNote: z.string().max(4000).optional(),
    requestId: id.optional(),
    visitId: id.optional(),
    planId: id.optional(),
    message: z.string().max(8000).optional(),
  },
  priceQuote: {
    items,
    taxRate: z.number().min(0).max(100).optional(),
    validUntil: date.optional(),
    validForDays: z.number().int().min(1).max(365).optional(),
    proposedStartAt: dateOrDay.optional(),
    preferredStartTime: time.optional(),
    planId: id.optional(),
    paymentPlan: z.enum(['SINGLE', 'INSTALMENTS']).optional(),
    title: z.string().max(200).optional(),
    message: z.string().max(8000).optional(),
    send: z.boolean().optional(),
  },
  respondQuote: {
    accept: z.boolean(),
    termsAccepted: z.boolean().optional(),
    reason: z
      .enum(['TOO_EXPENSIVE', 'ANOTHER_QUOTE', 'NOT_NEEDED_NOW', 'DISCUSS_FIRST', 'OTHER'])
      .optional(),
    note: z.string().max(2000).optional(),
  },
  issueRepairBalance: { repairVisitId: id },
  createRenewal: {
    previousContractId: id,
    planId: id.optional(),
    total: positive,
    paymentPlan: z.enum(['SINGLE', 'INSTALMENTS']).optional(),
    visitsIncluded: z.number().int().nonnegative().optional(),
    terms: z.string().max(20000).optional(),
  },
  createContract: {
    customerId: id,
    poolId: id,
    planId: id,
    kind: z.enum(['INSTALLATION', 'RENEWAL']).optional(),
    annualValue: positive.optional(),
    paymentPlan: z.enum(['SINGLE', 'INSTALMENTS']).optional(),
    visitsIncluded: z.number().int().nonnegative().max(366).optional(),
    startsAt: dateOrDay.optional(),
    endsAt: dateOrDay.optional(),
    signerName: z.string().max(160).optional(),
    signerTitle: z.string().max(120).optional(),
    notes: z.string().max(8000).optional(),
  },
  updateContract: {
    startsAt: dateOrDay.optional(),
    endsAt: dateOrDay.optional(),
    notes: z.string().max(8000).optional(),
    signerTitle: z.string().max(120).optional(),
    expectedSignerName: z.string().max(160).optional(),
    visitsIncluded: z.number().int().nonnegative().max(366).optional(),
  },
  signContract: {
    agree: z.literal(true),
    signerName: text,
    signerTitle: z.string().max(120).optional(),
    signatureUrl: assetUrl.optional(),
  },
  createInvoice: {
    customerId: id,
    poolId: id.optional(),
    kind: z.enum(['MANUAL', 'EXTRA', 'REPAIR']).optional(),
    status: z.enum(['DRAFT', 'ISSUED']).optional(),
    number: text.optional(),
    items,
    taxRate: z.number().min(0).max(100).optional(),
    issuedAt: dateOrDay.optional(),
    dueAt: dateOrDay.optional(),
    billingCycle: z.enum(['ONE_TIME', 'ANNUAL', 'MONTHLY']).optional(),
    notes: z.string().max(8000).optional(),
  },
  voidInvoice: { reason: z.string().max(1000).optional() },
  reviewCharge: {
    approve: z.boolean(),
    notes: z.string().max(2000).optional(),
    amount: positive.optional(),
  },
  createCharge: {
    poolId: id.optional(),
    requestId: id.optional(),
    visitId: id.optional(),
    description: text.max(300),
    quantity: positive.max(10000).optional(),
    unitPrice: positive.max(1000000),
    catalogItemId: id.optional(),
    notes: z.string().max(2000).optional(),
    invoiceNow: z.boolean().optional(),
    taxRate: z.number().min(0).max(100).optional(),
  },
  invoiceCharge: {
    amount: positive.optional(),
    description: z.string().max(300).optional(),
    taxRate: z.number().min(0).max(100).optional(),
  },
  createSchedule: {
    poolId: id,
    contractId: id.optional(),
    technicianId: id.optional(),
    frequency: z.enum(['WEEKLY', 'FORTNIGHTLY']).default('WEEKLY'),
    weekDay: z.number().int().min(0).max(6),
    startTime: time,
    startDate: date.optional(),
    endDate: date.optional(),
    serviceMinutes: z.number().int().min(1).max(720).optional(),
    replace: z.boolean().optional(),
    generate: z.boolean().optional(),
  },
  generate: { horizonDays: z.number().int().min(1).max(366).optional() },
  createVisit: {
    poolId: id,
    quoteId: id.optional(),
    scheduledAt: date,
    type: z
      .enum(['INSTALLATION', 'MAINTENANCE', 'REPAIR', 'EXTRA', 'EMERGENCY', 'INSPECTION'])
      .optional(),
    category: z
      .enum([
        'MAINTENANCE',
        'CHEMICAL_TREATMENT',
        'EQUIPMENT_REPAIR',
        'ALGAE_TREATMENT',
        'INSPECTION',
        'CLEANING',
        'INSTALLATION',
        'EMERGENCY',
        'OTHER',
      ])
      .optional(),
    urgency: z.enum(['NORMAL', 'URGENT', 'EMERGENCY']).optional(),
    title: z.string().max(200).optional(),
    technicianId: id.optional(),
    autoAssign: z.boolean().optional(),
    plannedDurationMinutes: z.number().int().min(1).max(720).optional(),
    notes: z.string().max(8000).optional(),
  },
  bulkAssign: {
    visitIds: z.array(id).min(1).max(100).optional(),
    date: z.iso.date().optional(),
  },
  assign: { technicianId: id },
  visitStatus: {
    status: z.enum([
      'ASSIGNED',
      'EN_ROUTE',
      'IN_PROGRESS',
      'SUBMITTED',
      'COMPLETED',
      'CANCELLED',
      'MISSED',
    ]),
    reason: z.string().max(1000).optional(),
    reasonCode: z
      .enum(['CUSTOMER_REQUESTED', 'NO_LONGER_NEEDED', 'RESCHEDULING', 'OTHER'])
      .optional(),
  },
  rescheduleVisit: {
    scheduledAt: date,
    plannedDurationMinutes: z.number().int().min(1).max(720).optional(),
    force: z.boolean().optional(),
  },
  submitReport: report,
  draftReport,
  officeCreateReport: { visitId: id, ...report },
  reviewReport: {
    ...review,
    issues: z
      .array(
        z.enum([
          'NOT_ENOUGH_PHOTOS',
          'READINGS_WRONG',
          'WORK_NOT_FINISHED',
          'VISIT_TOO_SHORT',
          'OTHER',
        ]),
      )
      .max(5)
      .optional(),
  },
  reviewCorrection: {
    ...review,
    priceAdjustment: z
      .object({
        amount: positive,
        description: z.string().max(300).optional(),
        validForDays: z.number().int().min(1).max(365).optional(),
      })
      .strict()
      .optional(),
  },
  correctPool: {
    visitId: id,
    changes: z
      .object({
        ...poolEnum,
        length: money.optional(),
        width: money.optional(),
        depth: money.optional(),
        maxDepth: money.optional(),
        volumeM3: money.optional(),
        accessInstructions: z.string().optional(),
        locationNotes: z.string().optional(),
        equipmentNotes: z.string().optional(),
        address: z.string().max(300).optional(),
      })
      .strict(),
  },
  updatePool: pool,
  createPool: { propertyId: id, ...pool, name: text },
  addEquipment: {
    poolId: id,
    ...equipment,
    status: z.enum(['ACTIVE', 'REPAIR_NEEDED', 'REPLACED', 'REMOVED']).optional(),
    replacedFromId: id.optional(),
  },
  replaceEquipment: { ...equipment, type: text.optional() },
  updateEquipment: {
    ...optional(equipment),
    status: z.enum(['ACTIVE', 'REPAIR_NEEDED', 'REPLACED', 'REMOVED']).optional(),
  },
  createDocument: {
    customerId: id.optional(),
    poolId: id.optional(),
    equipmentId: id.optional(),
    contractId: id.optional(),
    visitId: id.optional(),
    kind: z
      .enum(['MANUAL', 'WARRANTY', 'CERTIFICATE', 'REPORT', 'CONTRACT', 'INVOICE', 'OTHER'])
      .optional(),
    title: text.max(200),
    url: assetUrl,
    mimeType: z.string().max(100).optional(),
    visibility: z.enum(['CUSTOMER', 'INTERNAL']).optional(),
  },
  createTechnician: {
    name: text,
    email: z.string().email(),
    password: z.string().min(12).max(72).optional(),
    phone: z.string().optional(),
    avatarUrl: assetUrl.optional(),
    employeeCode: text.optional(),
    ...tech,
  },
  updateTechnician: {
    ...tech,
    name: text.optional(),
    email: z.string().email().optional(),
    employeeCode: text.max(40).optional(),
    phone: z.string().optional(),
    leaves: z
      .array(
        z
          .object({ from: date, to: date, reason: z.string().optional() })
          .strict()
          .refine((v) => new Date(v.from) <= new Date(v.to), 'Invalid leave range'),
      )
      .max(100)
      .optional(),
    active: z.boolean().optional(),
    unavailable: z.boolean().optional(),
  },
  setUnavailability: {
    from: dateOrDay,
    to: dateOrDay,
    kind: z.enum(['SICK', 'HOLIDAY', 'TRAINING', 'OTHER']),
    reason: z.string().max(500).optional(),
    action: z.enum(['REASSIGN', 'LEAVE_UNASSIGNED']).default('REASSIGN'),
  },
  removeTechnician: { action: z.enum(['REASSIGN', 'LEAVE_UNASSIGNED']).optional() },
  technicianLocation: { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) },
  createRequest: {
    poolId: id,
    kind: z
      .enum(['EQUIPMENT', 'WATER_QUALITY', 'CLEANING', 'EMERGENCY', 'INSPECTION', 'OTHER'])
      .optional(),
    urgency: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT', 'EMERGENCY']).optional(),
    description: text.max(8000),
    attachments: z.array(assetUrl).max(10).optional(),
  },
  assignRequest: {
    technicianId: id.optional(),
    scheduledAt: date,
    plannedDurationMinutes: z.number().int().min(1).max(720).optional(),
  },
  updateRequest: {
    status: z.enum(['CANCELLED', 'IN_PROGRESS', 'DONE']),
    reason: z.string().max(1000).optional(),
  },
  cancelRequest: { reason: z.string().max(1000).optional() },
  reportIncident: {
    poolId: id,
    visitId: id.optional(),
    severity: z.enum(['CAUTION', 'CRITICAL', 'LOW', 'MEDIUM', 'HIGH']).optional(),
    type: z.string().max(120).optional(),
    title: z.string().max(200).optional(),
    description: text.max(8000),
    attachments: z.array(assetUrl).max(10).optional(),
  },
  dispatchIncident: {
    technicianId: id,
    scheduledAt: date.optional(),
    plannedDurationMinutes: z.number().int().min(1).max(720).optional(),
  },
  updateIncident: {
    status: z.enum(['ACKNOWLEDGED', 'ASSIGNED', 'IN_PROGRESS', 'RESOLVED']),
    assigneeId: id.optional(),
    note: z.string().max(4000).optional(),
  },
  createCatalog: {
    kind: z.enum([
      'SERVICE',
      'PART',
      'CHEMICAL',
      'EQUIPMENT_TYPE',
      'EQUIPMENT_BRAND',
      'CHECKLIST_TASK',
      'WATER_RANGE',
    ]),
    ...catalogItem,
  },
  updateCatalog: optional(catalogItem),
  reorderCatalog: { ids: z.array(id).min(1).max(200) },
  createPlan: { code: z.string().max(40).optional(), ...plan },
  updatePlan: optional(plan),
  createStockItem: { name: text.max(120), sku: z.string().max(60).optional() },
  updateStockItem: {
    name: text.max(120).optional(),
    sku: z.string().max(60).optional(),
    active: z.boolean().optional(),
  },
  stockMovement: {
    type: z.enum(['IN', 'ADJUST']),
    quantity: z
      .number()
      .finite()
      .refine((n) => n !== 0, 'Quantity cannot be zero'),
    unitCost: money.optional(),
    note: z.string().max(500).optional(),
  },
  createLead: {
    name: text.max(160),
    email: z.string().trim().email().max(160).optional(),
    phone: z.string().trim().max(40).optional(),
    kind: z.enum(['QUOTE', 'CONTACT']).optional(),
    selectedPlanCode: z.string().max(80).optional(),
    poolLocation: z.string().max(250).optional(),
    poolSize: z.string().max(80).optional(),
    message: z.string().max(3000).optional(),
    notes: z.string().max(8000).optional(),
    status: z.enum(['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED']).optional(),
  },
  // Weekly visit: Monday to Friday, on the hour or half hour, 08:00 to 17:30.
  visitSlot: {
    weekDay: z.number().int().min(1).max(5),
    startTime: z
      .string()
      .regex(/^(0[89]|1[0-7]):(00|30)$/, 'Choose a time between 08:00 and 17:30'),
  },
  setCustomerPassword: { password: z.string().min(12).max(72) },
  replanVisit: {
    reasonCode: z.enum([
      'TECHNICIAN_SICK',
      'TECHNICIAN_HOLIDAY',
      'TECHNICIAN_UNAVAILABLE',
      'WEATHER',
      'NO_ACCESS',
      'OTHER',
    ]),
    reason: z.string().trim().max(1000).optional(),
    technicianId: id.optional(),
    scheduledAt: date.optional(),
    force: z.boolean().optional(),
  },
  updateLead: {
    status: z.enum(['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED']).optional(),
    notes: z.string().max(8000).optional(),
    assignedTo: id.optional(),
    customerId: id.optional(),
  },
  customerNote: { text: text.max(4000) },
  customerStatus: {
    accountStatus: z.enum(['APPROVED', 'SUSPENDED']),
    reason: z.string().max(1000).optional(),
  },
  updateProperty: {
    name: z.string().max(160).optional(),
    address: text.max(300).optional(),
    city: z.string().max(120).optional(),
    postalCode: z.string().max(20).optional(),
    location: location.optional(),
  },
  poolOnboarding: {
    poolId: id.optional(),
    poolName: z.string().max(120).optional(),
    location: z
      .object({
        propertyName: z.string().max(160).optional(),
        address: text.max(300),
        city: z.string().max(120).optional(),
        postalCode: z.string().max(20).optional(),
        accessInstructions: z.string().max(4000).optional(),
        location: location.optional(),
      })
      .strict(),
    specifications: z
      .object({
        poolType: poolEnum.poolType,
        volumeLitres: money.optional(),
        volumeM3: money.optional(),
        length: money.optional(),
        width: money.optional(),
        depth: money.optional(),
        maxDepth: money.optional(),
        waterType: poolEnum.waterType,
        surfaceType: poolEnum.surfaceType,
      })
      .strict()
      .optional(),
    shape: poolEnum.shape,
    photos: z.array(assetUrl).max(4).optional(),
    equipmentNotes: z.string().max(8000).optional(),
    preferredVisitWeekDay: z.number().int().min(0).max(6).optional(),
    preferredVisitTime: time.optional(),
    submit: z.boolean().optional(),
  },
};
export const workflowValidation = Object.fromEntries(
  Object.entries(shapes).map(([key, shape]) => [key, validate(z.object(shape).strict())]),
);
