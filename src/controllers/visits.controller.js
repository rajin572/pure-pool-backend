import * as service from '../services/visits.service.js';
import { createController, createFileController } from '../utils/controller.js';

export const customerVisits = createController(service.customerVisits);

export const visitDetails = createController(service.visitDetails);

export const createVisit = createController(service.createVisit);

export const assign = createController(service.assign);

export const rescheduleVisit = createController(service.rescheduleVisit);

export const restoreVisit = createController(service.restoreVisit);

export const bulkAssign = createController(service.bulkAssign);

export const technicianSuggestions = createController(service.technicianSuggestions);

export const scheduleBoard = createController(service.scheduleBoard);

export const scheduleCalendar = createController(service.scheduleCalendar);

export const route = createController(service.route);

export const visitStatus = createController(service.visitStatus);

export const completeInstallationVisit = createController(service.completeInstallationVisit);

export const createSchedule = createController(service.createSchedule);

export const schedules = createController(service.schedules);

export const generate = createController(service.generate);

export const saveReportDraft = createController(service.saveReportDraft);

export const submitReport = createController(service.submitReport);

export const reports = createController(service.reports);

export const reportDetails = createController(service.reportDetails);

export const reviewReport = createController(service.reviewReport);

export const officeCreateReport = createController(service.officeCreateReport);

export const reportPdf = createFileController(service.reportPdf);

export const replanVisit = createController(service.replanVisit);
