import { z } from 'zod';
import { authorize } from '../middleware/auth.js';
import { roles } from '../config/roles.js';
import { validate, id } from '../middleware/validate.js';
export const office = authorize(...roles.office);
export const field = authorize(...roles.field);
export const customerOrOffice = authorize('CUSTOMER', ...roles.office);

export const requiredStr = z.string().trim().min(1);
export const email = z.string().email();
export const object = id;
export const body = (shape) => validate(z.object(shape).strict());
export const params = validate(z.object({ id: object }), 'params');
