import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/customers.controller.js';
import { office, body, params, requiredStr, email, customerOrOffice, object } from './shared.js';
import { authorize } from '../middleware/auth.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { uploadSheet } from '../middleware/upload.js';

export const publicRoutes = Router();
publicRoutes.post(
  '/public/leads',
  body({
    name: requiredStr,
    email,
    phone: z.string().optional(),
    kind: z.enum(['QUOTE', 'CONTACT']).optional(),
    selectedPlanCode: z.string().max(80).optional(),
    poolLocation: z.string().max(250).optional(),
    poolSize: z.string().max(80).optional(),
    message: z.string().max(3000).optional(),
  }),
  controller.publicLead,
);
publicRoutes.get('/public/plans', controller.publicPlans);

const router = Router();
router.get('/search', office, controller.globalSearch);
router.get('/customers', office, controller.listCustomers);
router.get('/customers/:id', params, controller.customerDetails);
router.patch(
  '/customers/:id/status',
  office,
  params,
  v.customerStatus,
  controller.setCustomerStatus,
);
router.delete('/customers/:id', authorize('ADMIN', 'MANAGER'), params, controller.deleteCustomer);
// The office sets a new password for a customer (it can never read the old one).
router.post(
  '/customers/:id/password',
  authorize('ADMIN', 'MANAGER'),
  params,
  v.setCustomerPassword,
  controller.setCustomerPassword,
);
router.get('/customers/:id/notes', office, params, controller.listCustomerNotes);
router.post('/customers/:id/notes', office, params, v.customerNote, controller.addCustomerNote);
router.get('/signups', office, controller.listSignups);
router.get('/signups/:id', office, params, controller.signupDetails);
router.post(
  '/signups/:id/review',
  office,
  params,
  body({ approve: z.boolean(), reason: z.string().optional() }),
  controller.reviewSignup,
);
router.get('/onboarding', authorize('CUSTOMER'), controller.myOnboarding);
router.post(
  '/onboarding/pool',
  authorize('CUSTOMER'),
  v.poolOnboarding,
  controller.savePoolOnboarding,
);
router.get('/leads', office, controller.leads);
router.post('/leads', office, v.createLead, controller.createLead);
router.get('/leads/export', office, controller.exportLeads);
router.post('/leads/import', office, uploadSheet, controller.importLeads);
router.patch('/leads/:id', office, params, v.updateLead, controller.updateLead);
router.post(
  '/properties',
  customerOrOffice,
  body({
    customerId: object.optional(),
    name: requiredStr,
    address: requiredStr,
    city: z.string().optional(),
    postalCode: z.string().optional(),
    location: z.object({ lat: z.number(), lng: z.number() }).optional(),
    contacts: z
      .array(
        z
          .object({
            userId: object.optional(),
            name: z.string().max(160).optional(),
            email: z.string().email().optional(),
            permission: z.enum(['VIEW', 'MANAGE']).optional(),
          })
          .strict(),
      )
      .max(20)
      .optional(),
  }),
  controller.createProperty,
);
router.get('/properties', customerOrOffice, controller.properties);
router.patch(
  '/properties/:id',
  customerOrOffice,
  params,
  v.updateProperty,
  controller.updateProperty,
);
export default router;
