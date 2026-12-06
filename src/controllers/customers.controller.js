import * as service from '../services/customers.service.js';
import { createController } from '../utils/controller.js';

export const listCustomers = createController(service.listCustomers);

export const customerDetails = createController(service.customerDetails);

export const setCustomerStatus = createController(service.setCustomerStatus);
export const deleteCustomer = createController(service.deleteCustomer);

export const listCustomerNotes = createController(service.listCustomerNotes);

export const addCustomerNote = createController(service.addCustomerNote);

export const listSignups = createController(service.listSignups);

export const signupDetails = createController(service.signupDetails);

export const reviewSignup = createController(service.reviewSignup);

export const myOnboarding = createController(service.myOnboarding);

export const savePoolOnboarding = createController(service.savePoolOnboarding);

export const createProperty = createController(service.createProperty);

export const updateProperty = createController(service.updateProperty);

export const properties = createController(service.properties);

export const publicLead = createController(service.publicLead);

export const publicPlans = createController(service.publicPlans);

export const leads = createController(service.leads);

export const updateLead = createController(service.updateLead);

export const globalSearch = createController(service.globalSearch);
