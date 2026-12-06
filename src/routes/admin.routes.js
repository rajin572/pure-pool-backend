import { Router } from 'express';
import { z } from 'zod';
import * as controller from '../controllers/admin.controller.js';
import { authorize } from '../middleware/auth.js';
import { office, body } from './shared.js';
import { validate } from '../middleware/validate.js';

const settingKey = validate(
  z.object({ key: z.string().regex(/^[A-Za-z][A-Za-z0-9_.-]{1,63}$/) }),
  'params',
);

const router = Router();
router.get('/audit-logs', authorize('ADMIN', 'MANAGER'), controller.auditLogs);
router.get('/dashboard/overview', office, controller.dashboard);
router.get('/dashboard/navigation-counts', office, controller.navigationCounts);
router.get('/settings', office, controller.getSettings);
router.get('/settings/policies', office, controller.getPolicies);
router.put(
  '/settings/:key',
  office,
  settingKey,
  body({ value: z.unknown() }),
  controller.setSetting,
);
export default router;
