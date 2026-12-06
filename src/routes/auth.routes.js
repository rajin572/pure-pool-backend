import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/auth.controller.js';
import { requiredStr, email, body, params, office } from './shared.js';
import { assetUrl } from '../middleware/validate.js';
import { authorize } from '../middleware/auth.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { LOCALES } from '../models/accounts.model.js';

const code = z.string().regex(/^\d{6}$/, 'Enter the 6-digit code');
const locale = z.enum(LOCALES);

export const publicRoutes = Router();
publicRoutes.post(
  '/auth/register',
  body({
    name: requiredStr.min(2),
    email,
    password: z.string().min(12).max(72),
    phone: z.string().optional(),
    preferredLocale: locale.optional(),
  }),
  controller.register,
);
publicRoutes.post('/auth/login', body({ email, password: requiredStr }), controller.login);
publicRoutes.post('/auth/refresh', body({ refreshToken: requiredStr }), controller.refresh);
publicRoutes.post('/auth/forgot-password', body({ email }), controller.requestPasswordReset);
publicRoutes.post('/auth/verify-reset-code', body({ email, code }), controller.verifyResetCode);
publicRoutes.post(
  '/auth/reset-password',
  body({
    resetToken: requiredStr.optional(),
    token: requiredStr.optional(),
    email: email.optional(),
    code: code.optional(),
    newPassword: z.string().min(12).max(72),
  }),
  controller.resetPassword,
);
publicRoutes.post(
  '/auth/verify-email',
  body({ email: email.optional(), code: code.optional(), token: requiredStr.optional() }),
  controller.verifyEmail,
);
publicRoutes.post('/auth/resend-verification', body({ email }), controller.resendVerification);
publicRoutes.post(
  '/staff/accept-invite',
  body({ token: requiredStr, password: z.string().min(12).max(72) }),
  controller.acceptInvite,
);

const router = Router();
router.post('/auth/logout', controller.logout);
router.get('/auth/me', controller.me);
router.patch(
  '/auth/me',
  body({
    name: z.string().min(2).optional(),
    phone: z.string().optional(),
    preferredLocale: locale.optional(),
    avatarUrl: assetUrl.optional(),
    notificationPreferences: z
      .object({
        email: z.boolean().optional(),
        push: z.boolean().optional(),
        visitReminders: z.boolean().optional(),
        reports: z.boolean().optional(),
        billing: z.boolean().optional(),
      })
      .strict()
      .optional(),
  }),
  controller.updateMe,
);
router.post('/auth/me/deletion-request', controller.requestAccountDeletion);
router.post(
  '/auth/change-password',
  body({ currentPassword: requiredStr, newPassword: z.string().min(12).max(72) }),
  controller.changePassword,
);
router.post('/auth/request-verification', controller.requestVerification);
router.get('/staff', authorize('ADMIN', 'MANAGER'), controller.listStaff);
router.post(
  '/staff/invite',
  authorize('ADMIN', 'MANAGER'),
  body({
    email,
    name: requiredStr,
    phone: z.string().optional(),
    role: z.enum(['BACK_OFFICE', 'MANAGER']),
  }),
  controller.inviteStaff,
);
router.patch(
  '/staff/:id',
  authorize('ADMIN'),
  params,
  body({
    name: z.string().optional(),
    phone: z.string().optional(),
    role: z.enum(['BACK_OFFICE', 'MANAGER']).optional(),
    accountStatus: z.enum(['APPROVED', 'SUSPENDED']).optional(),
  }),
  controller.updateStaff,
);
router.get('/technicians', office, controller.listTechnicians);
router.post('/technicians', office, v.createTechnician, controller.createTechnician);
router.get('/technician/home', authorize('TECHNICIAN'), controller.technicianHome);
router.post(
  '/technician/location',
  authorize('TECHNICIAN'),
  v.technicianLocation,
  controller.updateMyLocation,
);
router.get('/technicians/:id', office, params, controller.technicianDetails);
router.patch('/technicians/:id', office, params, v.updateTechnician, controller.updateTechnician);
router.get('/technicians/:id/availability-impact', office, params, controller.availabilityImpact);
router.post(
  '/technicians/:id/unavailability',
  office,
  params,
  v.setUnavailability,
  controller.setUnavailability,
);
router.delete('/technicians/:id/unavailability', office, params, controller.clearUnavailability);
router.post(
  '/technicians/:id/remove',
  office,
  params,
  v.removeTechnician,
  controller.removeTechnician,
);
export default router;
