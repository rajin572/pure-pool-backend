import { z } from 'zod';
export const validate =
  (schema, part = 'body') =>
  (req, res, next) => {
    try {
      req[part] = schema.parse(req[part]);
      next();
    } catch (err) {
      next(err);
    }
  };
export const assetUrl = z.union([
  z.string().url(),
  z.string().regex(/^\/uploads\/[0-9a-f-]+\.(?:jpg|png|webp|pdf)$/),
]);
export const id = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ObjectId');
export const pagination = z
  .object({
    page: z.coerce.number().int().min(1).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    search: z.string().max(150).optional(),
  })
  .passthrough();
