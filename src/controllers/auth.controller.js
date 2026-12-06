import * as service from '../services/auth.service.js';
import { createController } from '../utils/controller.js';

export const register = createController(service.register);

export const login = createController(service.login);

export const refresh = createController(service.refresh);

export const logout = createController(service.logout);

export const me = createController(service.me);

export const updateMe = createController(service.updateMe);

export const requestAccountDeletion = createController(service.requestAccountDeletion);

export const changePassword = createController(service.changePassword);

export const requestPasswordReset = createController(service.requestPasswordReset);

export const verifyResetCode = createController(service.verifyResetCode);

export const resetPassword = createController(service.resetPassword);

export const verifyEmail = createController(service.verifyEmail);

export const resendVerification = createController(service.resendVerification);

export const requestVerification = createController(service.requestVerification);

export const listStaff = createController(service.listStaff);

export const inviteStaff = createController(service.inviteStaff);

export const acceptInvite = createController(service.acceptInvite);

export const updateStaff = createController(service.updateStaff);

export const listTechnicians = createController(service.listTechnicians);

export const technicianDetails = createController(service.technicianDetails);

export const createTechnician = createController(service.createTechnician);

export const updateTechnician = createController(service.updateTechnician);

export const availabilityImpact = createController(service.availabilityImpact);

export const setUnavailability = createController(service.setUnavailability);

export const clearUnavailability = createController(service.clearUnavailability);

export const removeTechnician = createController(service.removeTechnician);

export const updateMyLocation = createController(service.updateMyLocation);

export const technicianHome = createController(service.technicianHome);
