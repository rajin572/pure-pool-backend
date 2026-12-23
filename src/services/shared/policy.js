import { z } from 'zod';
import { Setting } from '../../models/index.js';
import { AppError } from '../../errors/app-error.js';

/*
 * Commercial policies.
 *
 * Defaults follow the client's final decisions of 19 November 2026 (clientApproved: true).
 * The only open item is the chemical allowance formula (allowanceFormulaConfirmed: false).
 * Back Office (ADMIN) can override any field through PUT /settings/:key without a code
 * change; stored values are merged over these defaults.
 */
export const POLICY_DEFAULTS = {
  // Client #5: every repair, small or large, is 50 % upfront + 50 % on completion, and the
  // customer's digital signature is always required. 0 = applies from the first euro.
  repairBillingPolicy: {
    clientApproved: true,
    depositThresholdEUR: 0,
    depositPercentage: 50,
    signatureThresholdEUR: 0,
  },
  // Client #2: one free extra maintenance visit per pool per contract year, reset on renewal.
  complimentaryExtraVisitPolicy: {
    clientApproved: true,
    enabled: true,
    scope: 'PER_POOL_PER_CONTRACT_YEAR',
    freeVisitsPerYear: 1,
    visitTypes: ['EXTRA'],
    autoApplyOnCompletion: true,
  },
  // Client #3: the customer pays for chemicals above the included allowance. Back Office
  // verifies each charge; approval issues the invoice. The allowance formula is still the
  // designer's proposal (not confirmed by the client):
  // allowance = catalog "usual amount" x max(1, volumeM3 / referenceVolumeM3) x toleranceMultiplier
  chemicalAllowancePolicy: {
    clientApproved: true,
    allowanceFormulaConfirmed: false,
    enabled: true,
    chargeExcessToCustomer: true,
    referenceVolumeM3: 50,
    toleranceMultiplier: 1.5,
    allowances: {},
  },
  // Client #4: Back Office must verify every correction of pool information before it is
  // saved; approval may change the price (price adjustment quote for the customer).
  // Operational notes (access, location notes, equipment notes, photos) still apply directly.
  commercialPoolCorrectionPolicy: {
    clientApproved: true,
    reviewFields: [
      'poolType',
      'shape',
      'volumeM3',
      'length',
      'width',
      'depth',
      'maxDepth',
      'waterType',
      'surfaceType',
      'address',
    ],
    allowPriceAdjustment: true,
  },
  // Automatic visit-report flags shown in Back Office "Visit reports".
  reportFlagPolicy: {
    minPhotosEach: 2,
    shortVisitMinutes: 30,
    flagIdenticalReadings: true,
  },
  // Prices and services > Labour rate. Used to pre-fill quote lines from technician requests.
  labourRate: { hourlyRateEUR: 40 },
  quoteDefaults: { validDays: 14, taxRate: 21, minTechnicianPhotos: 2 },
  invoiceDefaults: { dueDays: 14, taxRate: 21 },
  contractDefaults: { renewalReminderDays: 30, endingSoonDays: 60 },
  // Issuer block on every PDF (from the client's own documents, 21 December 2026). The tax ID on
  // those examples is not a valid NIF, so it stays empty (and is left out) until the office sets it.
  companyProfile: {
    name: 'PUREPOOL',
    taxId: '',
    address: 'Plaça Espanya, 1, 03801 Alcoi, Alicante',
    // Contact details from the client, 23 December 2026.
    email: 'infopurepool@gmail.com',
    phone: '+34 645 26 12 72',
    website: 'www.purepool.es',
  },
  // "Tarifas por visita" on every plan's terms page (client document, 22 December 2026). Net of VAT.
  visitTariffs: { ordinaryVisitEUR: 20.37, emergencyInHoursEUR: 40 },
  // Prices and services > Costs: the lowest margin the office wants to keep. The "maximum
  // discount" of a product is the discount that brings it down to this margin.
  costPolicy: { minMarginPercent: 30 },
  // Warranty of the machines sold with a plan, from the installation day (client 23 Dec 2026).
  warrantyPolicy: { years: 3 },
  // A plan paid in instalments (client 23 Dec 2026): 50 % when signing, then the rest in equal
  // monthly payments (6 payments in all). Each later payment is invoiced a few days before it is due.
  instalmentPolicy: { count: 6, firstPercent: 50, intervalMonths: 1, issueDaysBefore: 7 },
};

const money = z.number().finite().nonnegative();
const VALIDATORS = {
  repairBillingPolicy: z
    .object({
      clientApproved: z.boolean().optional(),
      depositThresholdEUR: money.optional(),
      depositPercentage: z.number().gt(0).lt(100).optional(),
      signatureThresholdEUR: money.optional(),
      version: z.union([z.string(), z.number()]).optional(),
    })
    .strict(),
  complimentaryExtraVisitPolicy: z
    .object({
      clientApproved: z.boolean().optional(),
      enabled: z.boolean().optional(),
      scope: z.literal('PER_POOL_PER_CONTRACT_YEAR').optional(),
      freeVisitsPerYear: z.number().int().min(0).max(52).optional(),
      visitTypes: z.array(z.enum(['EXTRA', 'EMERGENCY', 'REPAIR', 'INSPECTION'])).optional(),
      autoApplyOnCompletion: z.boolean().optional(),
    })
    .strict(),
  chemicalAllowancePolicy: z
    .object({
      clientApproved: z.boolean().optional(),
      allowanceFormulaConfirmed: z.boolean().optional(),
      enabled: z.boolean().optional(),
      chargeExcessToCustomer: z.boolean().optional(),
      referenceVolumeM3: z.number().positive().optional(),
      toleranceMultiplier: z.number().min(1).max(10).optional(),
      allowances: z
        .record(z.string(), z.object({ quantity: money, unit: z.string().min(1) }).strict())
        .optional(),
    })
    .strict(),
  commercialPoolCorrectionPolicy: z
    .object({
      clientApproved: z.boolean().optional(),
      reviewFields: z
        .array(
          z.enum([
            'poolType',
            'shape',
            'volumeM3',
            'length',
            'width',
            'depth',
            'maxDepth',
            'waterType',
            'surfaceType',
            'address',
          ]),
        )
        .optional(),
      allowPriceAdjustment: z.boolean().optional(),
    })
    .strict(),
  reportFlagPolicy: z
    .object({
      minPhotosEach: z.number().int().min(0).max(20).optional(),
      shortVisitMinutes: z.number().int().min(0).max(600).optional(),
      flagIdenticalReadings: z.boolean().optional(),
    })
    .strict(),
  labourRate: z.object({ hourlyRateEUR: money }).strict(),
  quoteDefaults: z
    .object({
      validDays: z.number().int().min(1).max(365).optional(),
      taxRate: z.number().min(0).max(100).optional(),
      minTechnicianPhotos: z.number().int().min(0).max(10).optional(),
    })
    .strict(),
  invoiceDefaults: z
    .object({
      dueDays: z.number().int().min(0).max(365).optional(),
      taxRate: z.number().min(0).max(100).optional(),
    })
    .strict(),
  contractDefaults: z
    .object({
      renewalReminderDays: z.number().int().min(1).max(365).optional(),
      endingSoonDays: z.number().int().min(1).max(365).optional(),
    })
    .strict(),
  companyProfile: z
    .object({
      name: z.string().trim().min(1).max(120).optional(),
      taxId: z.string().trim().max(20).optional(),
      address: z.string().trim().max(200).optional(),
      email: z.union([z.literal(''), z.string().trim().email().max(120)]).optional(),
      phone: z.string().trim().max(40).optional(),
      website: z.string().trim().max(120).optional(),
    })
    .strict(),
  visitTariffs: z
    .object({ ordinaryVisitEUR: money.optional(), emergencyInHoursEUR: money.optional() })
    .strict(),
  costPolicy: z.object({ minMarginPercent: z.number().min(0).max(95).optional() }).strict(),
  warrantyPolicy: z.object({ years: z.number().min(0).max(30).optional() }).strict(),
  instalmentPolicy: z
    .object({
      count: z.number().int().min(2).max(24).optional(),
      firstPercent: z.number().gt(0).lt(100).optional(),
      intervalMonths: z.number().int().min(1).max(12).optional(),
      issueDaysBefore: z.number().int().min(0).max(60).optional(),
    })
    .strict(),
};

export const COMMERCIAL_POLICY_KEYS = [
  'repairBillingPolicy',
  'complimentaryExtraVisitPolicy',
  'chemicalAllowancePolicy',
  'commercialPoolCorrectionPolicy',
  'companyProfile',
  'visitTariffs',
  'costPolicy',
  'warrantyPolicy',
  'instalmentPolicy',
];

export function validatePolicyValue(key, value) {
  const validator = VALIDATORS[key];
  if (!validator) return value;
  const result = validator.safeParse(value);
  if (!result.success)
    throw new AppError(
      422,
      result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      'VALIDATION_ERROR',
    );
  return result.data;
}

export async function getPolicy(key, session) {
  const stored = await Setting.findOne({ key }).session(session || null);
  const value = stored?.value && typeof stored.value === 'object' ? stored.value : {};
  return { ...(POLICY_DEFAULTS[key] || {}), ...value };
}

export async function allPolicies() {
  const entries = await Promise.all(
    Object.keys(POLICY_DEFAULTS).map(async (key) => [key, await getPolicy(key)]),
  );
  return Object.fromEntries(entries);
}
