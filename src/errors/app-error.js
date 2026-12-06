export class AppError extends Error {
  constructor(status, message, code = 'ERROR') {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    Error.captureStackTrace?.(this, AppError);
  }

  static from(error) {
    let status = error.status || 500;
    let message = error.message || 'Internal server error';
    let code = error.code || 'INTERNAL_ERROR';

    if (error.name === 'ValidationError') {
      status = 422;
      code = 'VALIDATION_ERROR';
      message = Object.values(error.errors)
        .map((item) => item.message)
        .join('; ');
    }
    if (error.name === 'CastError') {
      status = 400;
      code = 'INVALID_ID';
      message = 'Invalid resource ID';
    }
    if (error.code === 11000) {
      status = 409;
      code = 'DUPLICATE';
      message = 'Record already exists';
    }
    if (error.name === 'ZodError') {
      status = 422;
      code = 'VALIDATION_ERROR';
      message = error.issues.map((item) => `${item.path.join('.')}: ${item.message}`).join('; ');
    }
    if (error.name === 'MulterError') {
      status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 422;
      code = error.code;
      message = error.message;
    }

    return new AppError(status, message, code);
  }
}
