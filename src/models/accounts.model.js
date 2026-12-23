import { create, str, state, ref, snap } from './schema.js';

export const LOCALES = ['en', 'es', 'fr', 'de', 'nl'];

export const User = create(
  'User',
  {
    name: str(true),
    email: { ...str(true), lowercase: true, unique: true },
    phone: str(),
    passwordHash: { type: String, select: false },
    role: state(['CUSTOMER', 'TECHNICIAN', 'BACK_OFFICE', 'MANAGER', 'ADMIN'], 'CUSTOMER'),
    accountStatus: state(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'SUSPENDED'], 'PENDING_REVIEW'),
    emailVerified: { type: Boolean, default: false },
    preferredLocale: state(LOCALES, 'es'),
    avatarUrl: str(),
    notificationPreferences: {
      email: { type: Boolean, default: true },
      push: { type: Boolean, default: true },
      visitReminders: { type: Boolean, default: true },
      reports: { type: Boolean, default: true },
      billing: { type: Boolean, default: true },
    },
    deletionRequestedAt: Date,
    deletedAt: Date,
    refreshHash: { type: String, select: false },
    refreshExpiresAt: Date,
    lastLoginAt: Date,
    tokenVersion: { type: Number, default: 0, select: false },
    resetHash: { type: String, select: false },
    resetExpiresAt: Date,
    resetAttempts: { type: Number, default: 0, select: false },
    verificationHash: { type: String, select: false },
    verificationExpiresAt: Date,
    verificationAttempts: { type: Number, default: 0, select: false },
  },
  [[{ role: 1, accountStatus: 1 }, {}]],
);

export const Signup = create('Signup', {
  customerId: ref('User', true),
  poolIds: [ref('Pool')],
  status: state(['WAITING', 'APPROVED', 'TURNED_DOWN'], 'WAITING'),
  submittedAt: Date,
  reviewedBy: ref('User'),
  reviewedAt: Date,
  reason: str(),
  snapshot: snap,
});

export const TechnicianProfile = create('TechnicianProfile', {
  userId: { ...ref('User', true), unique: true },
  // Client 23 Dec 2026: installers (installation jobs, installation photos and machines) have their
  // own accounts, separate from the technicians who do the regular visits.
  kind: state(['TECHNICIAN', 'INSTALLER'], 'TECHNICIAN'),
  employeeCode: { ...str(), unique: true, sparse: true },
  jobTitle: str(),
  specialties: [String],
  area: String,
  startDate: Date,
  notes: String,
  dailyCapacity: { type: Number, min: 1, max: 30, default: 8 },
  assignmentRevision: { type: Number, default: 0 },
  workingDays: { type: [Number], default: [1, 2, 3, 4, 5] },
  shiftStart: { type: String, default: '08:00' },
  shiftEnd: { type: String, default: '17:00' },
  leaves: [
    {
      from: Date,
      to: Date,
      reason: String,
      kind: { type: String, enum: ['SICK', 'HOLIDAY', 'TRAINING', 'OTHER'] },
      createdBy: ref('User'),
    },
  ],
  removedAt: Date,
  baseLocation: { lat: Number, lng: Number },
  lastLocation: { lat: Number, lng: Number, at: Date },
  unavailable: { type: Boolean, default: false },
  active: { type: Boolean, default: true },
});

export const Lead = create(
  'Lead',
  {
    name: str(true),
    // Required on the website form; a lead entered or imported by the office may have only a phone.
    email: { ...str(), lowercase: true },
    phone: String,
    kind: state(['QUOTE', 'CONTACT'], 'QUOTE'),
    selectedPlanCode: String,
    poolLocation: String,
    poolSize: String,
    message: String,
    status: state(['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED'], 'NEW'),
    // WEBSITE = the public form; MANUAL / IMPORT = entered by the office.
    source: state(['WEBSITE', 'MANUAL', 'IMPORT'], 'WEBSITE'),
    assignedTo: ref('User'),
    customerId: ref('User'),
    notes: String,
  },
  [[{ status: 1, createdAt: -1 }, {}]],
);

// Internal back-office notes shown on the customer page (author + timestamp).
export const CustomerNote = create(
  'CustomerNote',
  {
    customerId: ref('User', true),
    authorId: ref('User', true),
    text: str(true),
  },
  [[{ customerId: 1, createdAt: -1 }, {}]],
);
