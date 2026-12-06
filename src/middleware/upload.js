import multer from 'multer';
import { AppError } from '../errors/app-error.js';

export const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 4 },
  fileFilter: (context, file, cb) =>
    allowed.includes(file.mimetype)
      ? cb(null, true)
      : cb(new AppError(415, 'Unsupported file type')),
}).array('files', 4);

const allowed = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];
