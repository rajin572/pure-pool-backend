import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as models from '../src/models/index.js';
import { ApiResponse } from '../src/utils/api-response.js';
import { AppError } from '../src/errors/app-error.js';
import { createController } from '../src/utils/controller.js';
import { schemaSnapshot } from './helpers/schema-snapshot.js';
import { sourceAST, nodes } from './helpers/source.js';

test('model fields and collections remain compatible with the expected scheduling indexes', () => {
  const original = JSON.parse(fs.readFileSync('tests/fixtures/model-schemas.json', 'utf8'));
  assert.deepEqual(schemaSnapshot(models), original);
  assert.equal(fs.readdirSync('src/models').filter((name) => name.endsWith('.model.js')).length, 9);
});

test('controllers delegate to services without importing database models', () => {
  for (const file of fs.readdirSync('src/controllers')) {
    const ast = sourceAST(`src/controllers/${file}`);
    assert.equal(
      nodes(
        ast,
        (node) => node.type === 'ImportDeclaration' && /models|mongoose/.test(node.source.value),
      ).length,
      0,
      file,
    );
  }
});

test('business services have no Express dependency or HTTP response calls', () => {
  const files = fs
    .readdirSync('src/services', { recursive: true })
    .filter((file) => file.endsWith('.js'));
  for (const file of files) {
    const ast = sourceAST(`src/services/${file}`);
    assert.equal(
      nodes(
        ast,
        (node) =>
          node.type === 'ImportDeclaration' &&
          /express|controllers|middleware|api-response/.test(node.source.value),
      ).length,
      0,
      file,
    );
    assert.equal(
      nodes(ast, (node) => node.type === 'Identifier' && ['req', 'res'].includes(node.name)).length,
      0,
      file,
    );
  }
});

test('response class preserves success, creation, pagination and error payloads', () => {
  assert.deepEqual(ApiResponse.success({ id: 1 }).toJSON(), { success: true, data: { id: 1 } });
  const created = ApiResponse.success({ id: 1 }, 201);
  assert.equal(created.status, 201);
  assert.deepEqual(created.toJSON(), { success: true, data: { id: 1 } });
  assert.deepEqual(ApiResponse.success([], 200, { page: 1, limit: 20, total: 0 }).toJSON(), {
    success: true,
    data: [],
    meta: { page: 1, limit: 20, total: 0 },
  });
  assert.deepEqual(ApiResponse.error(403, 'FORBIDDEN', 'Forbidden').toJSON(), {
    success: false,
    error: { code: 'FORBIDDEN', message: 'Forbidden' },
  });
});

test('error class preserves database, validation and upload error mappings', () => {
  const cases = [
    [new AppError(401, 'Unauthorized', 'AUTH_REQUIRED'), 401, 'AUTH_REQUIRED', 'Unauthorized'],
    [{ code: 11000 }, 409, 'DUPLICATE', 'Record already exists'],
    [{ name: 'CastError' }, 400, 'INVALID_ID', 'Invalid resource ID'],
    [
      { name: 'ValidationError', errors: { email: { message: 'Invalid email' } } },
      422,
      'VALIDATION_ERROR',
      'Invalid email',
    ],
    [
      { name: 'ZodError', issues: [{ path: ['name'], message: 'Required' }] },
      422,
      'VALIDATION_ERROR',
      'name: Required',
    ],
    [
      { name: 'MulterError', code: 'LIMIT_FILE_SIZE', message: 'File too large' },
      413,
      'LIMIT_FILE_SIZE',
      'File too large',
    ],
  ];
  for (const [input, status, code, message] of cases) {
    const error = AppError.from(input);
    assert.ok(error instanceof AppError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.message, message);
  }
});

test('controller adapter passes plain context and preserves response status and errors', async () => {
  const request = {
    user: { id: 1 },
    body: { name: 'Pool' },
    params: {},
    query: {},
    ip: '127.0.0.1',
    headers: {},
    files: [],
    app: { get: () => undefined },
  };
  let sent;
  const response = {
    status(code) {
      sent = { status: code };
      return this;
    },
    json(body) {
      sent.body = body;
      return this;
    },
  };
  const handler = createController(async (context) => {
    assert.equal(context.user, request.user);
    assert.equal(context.body, request.body);
    assert.equal('app' in context, false);
    assert.equal('res' in context, false);
    return { data: { id: 1 }, created: true };
  });
  await handler(request, response, (error) => {
    throw error;
  });
  assert.deepEqual(sent, { status: 201, body: { success: true, data: { id: 1 } } });
  const expected = new AppError(409, 'Conflict');
  let forwarded;
  await createController(async () => {
    throw expected;
  })(request, response, (error) => {
    forwarded = error;
  });
  assert.equal(forwarded, expected);
});
