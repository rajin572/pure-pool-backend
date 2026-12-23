import * as service from '../services/warranty.service.js';
import { createController } from '../utils/controller.js';

export const claims = createController(service.claims);

export const claimDetails = createController(service.claimDetails);

export const createClaim = createController(service.createClaim);

export const updateClaim = createController(service.updateClaim);
