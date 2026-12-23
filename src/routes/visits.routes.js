import { Router } from 'express';
import * as controller from '../controllers/visits.controller.js';
import { workflowValidation as v } from '../middleware/workflow-validation.js';
import { office, field, params } from './shared.js';
import { validate, id } from '../middleware/validate.js';
import { z } from 'zod';

const technicianParam = validate(z.object({ technicianId: id }), 'params');

const router = Router();
router.post('/visits/:id/report', field, params, v.submitReport, controller.submitReport);
router.put('/visits/:id/report/draft', field, params, v.draftReport, controller.saveReportDraft);
router.get('/visit-reports', controller.reports);
router.post('/visit-reports', office, v.officeCreateReport, controller.officeCreateReport);
router.get('/visit-reports/:id', params, controller.reportDetails);
router.get('/visit-reports/:id/pdf', params, controller.reportPdf);
router.post('/visit-reports/:id/review', office, params, v.reviewReport, controller.reviewReport);
router.get('/schedules', controller.schedules);
router.post('/schedules', office, v.createSchedule, controller.createSchedule);
router.post('/schedules/:id/generate', office, params, v.generate, controller.generate);
router.get('/schedule/board', office, controller.scheduleBoard);
router.get('/schedule/calendar', controller.scheduleCalendar);
router.get('/visits', controller.customerVisits);
router.post('/visits', office, v.createVisit, controller.createVisit);
router.post('/visits/auto-assign', office, v.bulkAssign, controller.bulkAssign);
router.get('/visits/technician-suggestions', office, controller.technicianSuggestions);
router.get('/visits/:id', params, controller.visitDetails);
router.get('/routes/:technicianId', field, technicianParam, controller.route);
router.post('/visits/:id/assign', office, params, v.assign, controller.assign);
router.patch(
  '/visits/:id/reschedule',
  office,
  params,
  v.rescheduleVisit,
  controller.rescheduleVisit,
);
router.post('/visits/:id/restore', office, params, controller.restoreVisit);
router.post('/visits/:id/replan', office, params, v.replanVisit, controller.replanVisit);
router.patch('/visits/:id/status', field, params, v.visitStatus, controller.visitStatus);
router.post(
  '/visits/:id/complete-installation',
  field,
  params,
  controller.completeInstallationVisit,
);
export default router;
