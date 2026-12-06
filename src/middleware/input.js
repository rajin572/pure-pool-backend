import { AppError } from '../errors/app-error.js';

// Mongo operators must never be supplied as user-controlled filter values.
export function safeInput(req, res, next) {
  const inspect = (value) => {
    if (value && typeof value === 'object')
      for (const [key, nested] of Object.entries(value)) {
        if (
          key.startsWith('$') ||
          key.includes('.') ||
          ['__proto__', 'constructor', 'prototype'].includes(key)
        )
          throw new AppError(422, 'Invalid input key');
        inspect(nested);
      }
  };
  try {
    inspect(req.body);
    inspect(req.query);
    if (Object.values(req.query).some((value) => typeof value !== 'string'))
      throw new AppError(422, 'Query parameters must be single values');
    next();
  } catch (error) {
    next(error);
  }
}
