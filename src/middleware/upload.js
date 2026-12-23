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

// Lead import: one .xlsx or .csv file (browsers report CSV under several types).
const SHEET_TYPES = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/csv',
  'application/csv',
  'text/plain',
  'application/vnd.ms-excel',
  'application/octet-stream',
];
export const uploadSheet = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (context, file, cb) =>
    SHEET_TYPES.includes(file.mimetype) && /\.(xlsx|csv)$/i.test(file.originalname)
      ? cb(null, true)
      : cb(new AppError(415, 'Choose an Excel (.xlsx) or CSV file')),
}).array('file', 1);
