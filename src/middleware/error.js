import { AppError } from '../errors/app-error.js';
import { ApiResponse } from '../utils/api-response.js';

export function notFound(req, res, next) {
  next(new AppError(404, 'Route not found', 'NOT_FOUND'));
}

export function errorHandler(error, req, res, next) {
  const { status, code, message } = AppError.from(error);
  if (status >= 500) console.error(error);
  return ApiResponse.error(status, code, status >= 500 ? 'Internal server error' : message).send(
    res,
  );
}
