import { ApiResponse } from './api-response.js';
import { asyncHandler } from './async-handler.js';

const contextOf = (req) => ({
  user: req.user,
  body: req.body,
  params: req.params,
  query: req.query,
  ip: req.ip,
  headers: req.headers,
  files: req.files,
  io: req.app.get('io'),
});

// Services receive plain request data, never Express request/response objects.
export const createController = (action) =>
  asyncHandler(async (req, res) => {
    const { data, created = false, meta } = await action(contextOf(req));

    return ApiResponse.success(data, created ? 201 : 200, meta).send(res);
  });

// Binary downloads (PDF invoices, quotes, contracts). The service returns { file, filename }.
export const createFileController = (action) =>
  asyncHandler(async (req, res) => {
    const { file, filename, contentType = 'application/pdf' } = await action(contextOf(req));
    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${req.query.inline === 'true' ? 'inline' : 'attachment'}; filename="${String(filename).replace(/[^\w.-]/g, '_')}"`,
    );
    return res.status(200).send(file);
  });
