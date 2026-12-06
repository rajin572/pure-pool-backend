import { ApiResponse } from '../utils/api-response.js';
import * as service from '../services/admin.service.js';
import { createController } from '../utils/controller.js';

export const getSettings = createController(service.getSettings);

export const getPolicies = createController(service.getPolicies);

export const setSetting = createController(service.setSetting);

export const auditLogs = createController(service.auditLogs);

export const dashboard = createController(service.dashboard);

export const navigationCounts = createController(service.navigationCounts);

export const health = (req, res) =>
  new ApiResponse(200, { status: 'ok', service: 'pure-pool-api' }).send(res);
