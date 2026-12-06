import * as service from '../services/requests.service.js';
import { createController } from '../utils/controller.js';

export const createRequest = createController(service.createRequest);

export const requests = createController(service.requests);

export const requestDetails = createController(service.requestDetails);

export const assignRequest = createController(service.assignRequest);

export const updateRequest = createController(service.updateRequest);

export const unassignRequest = createController(service.unassignRequest);

export const cancelMyRequest = createController(service.cancelMyRequest);

export const incidents = createController(service.incidents);

export const incidentDetails = createController(service.incidentDetails);

export const reportIncident = createController(service.reportIncident);

export const dispatchIncident = createController(service.dispatchIncident);

export const updateIncident = createController(service.updateIncident);
