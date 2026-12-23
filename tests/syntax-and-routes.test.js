import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import routes from '../src/routes/index.js';
import { authenticate } from '../src/middleware/auth.js';
import { sourceAST, nodes, exportedAction } from './helpers/source.js';

function inventory(router, protectedRoute = false) {
  const result = [];
  let guarded = protectedRoute;
  for (const layer of router.stack) {
    if (layer.handle === authenticate) {
      guarded = true;
      continue;
    }
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods))
        result.push({ name: `${method.toUpperCase()} ${layer.route.path}`, protected: guarded });
    } else if (layer.handle?.stack) result.push(...inventory(layer.handle, guarded));
  }
  return result;
}

function collectionRequests(items) {
  return items.flatMap((item) => (item.item ? collectionRequests(item.item) : [item]));
}

function postmanRoute(item, registered) {
  const raw = typeof item.request.url === 'string' ? item.request.url : item.request.url.raw;
  const pathname = raw.replace('{{baseUrl}}/api/v1', '').split('?')[0];
  return registered.filter((route) => {
    const [method, path] = route.name.split(' ');
    const pattern = path
      .split('/')
      .map((segment) => (segment.startsWith(':') ? '\\{\\{\\w+\\}\\}' : segment))
      .join('/');
    return method === item.request.method && new RegExp('^' + pattern + '$').test(pathname);
  });
}

test('Postman matches every registered method and path independently of request labels', () => {
  const postman = JSON.parse(
    fs.readFileSync('postman/Pure_Pool_API.postman_collection.json', 'utf8'),
  );
  const registered = inventory(routes);
  const items = collectionRequests(postman.item);
  const actual = items.map((item) => {
    const matches = postmanRoute(item, registered);
    assert.equal(matches.length, 1, item.name + ': invalid or unresolved route');
    return matches[0].name;
  });
  assert.deepEqual(actual.sort(), registered.map((route) => route.name).sort());
  assert.equal(new Set(actual).size, actual.length);
});

test('Postman has a separate user folder and action names rather than raw HTTP labels', () => {
  const postman = JSON.parse(
    fs.readFileSync('postman/Pure_Pool_API.postman_collection.json', 'utf8'),
  );
  const user = postman.item.find((folder) => folder.name === 'User');
  assert.ok(user);
  const names = user.item.map((item) => item.name);
  for (const name of [
    'Get My Profile',
    'Update My Profile',
    'Change My Password',
    'List My Notifications',
  ])
    assert.ok(names.includes(name));
  for (const folder of postman.item) {
    const names = collectionRequests(folder.item).map((item) => item.name);
    assert.equal(new Set(names).size, names.length);
    for (const name of names) assert.doesNotMatch(name, /^(GET|POST|PATCH|PUT|DELETE)\s|\/auth\//);
  }
});

test('Postman authorization and resource variables match the backend', () => {
  const postman = JSON.parse(
    fs.readFileSync('postman/Pure_Pool_API.postman_collection.json', 'utf8'),
  );
  const environment = JSON.parse(
    fs.readFileSync('postman/Pure_Pool_Local.postman_environment.json', 'utf8'),
  );
  const variables = new Set(environment.values.map((variable) => variable.key));
  for (const event of postman.event || [])
    assert.doesNotThrow(() => new vm.Script(event.script.exec.join('\n')));
  assert.equal(postman.auth.type, 'bearer');
  assert.equal(postman.auth.bearer[0].value, '{{accessToken}}');
  for (const item of collectionRequests(postman.item)) {
    const [route] = postmanRoute(item, inventory(routes));
    assert.equal(item.request.auth?.type === 'noauth', !route.protected, item.name);
    assert.ok(item.request.description.includes('**Access:**'), item.name);
    assert.ok(item.request.description.includes('**Endpoint:**'), item.name);
    const serialized = JSON.stringify(item.request);
    for (const match of serialized.matchAll(/\{\{(\w+)\}\}/g))
      assert.ok(variables.has(match[1]), item.name + ': missing ' + match[1]);
    assert.doesNotMatch(serialized, /\{\{(?:id|key)\}\}/);
    assert.ok(
      item.event.some((event) => event.listen === 'test'),
      item.name,
    );
    for (const event of item.event)
      assert.doesNotThrow(() => new vm.Script(event.script.exec.join('\n')), item.name);
  }
});

test('the same public endpoints remain outside authentication', () => {
  assert.deepEqual(
    inventory(routes)
      .filter((item) => !item.protected)
      .map((item) => item.name)
      .sort(),
    [
      'POST /auth/register',
      'POST /auth/login',
      'POST /auth/refresh',
      'POST /auth/forgot-password',
      'POST /auth/reset-password',
      'POST /auth/verify-email',
      'POST /auth/verify-reset-code',
      'POST /auth/resend-verification',
      'POST /staff/accept-invite',
      'POST /public/leads',
      'GET /public/plans',
      'GET /quote-links/:token',
      'GET /quote-links/:token/pdf',
    ].sort(),
  );
});

test('environment has no actual credentials', () => {
  const env = JSON.parse(
    fs.readFileSync('postman/Pure_Pool_Local.postman_environment.json', 'utf8'),
  );
  assert.ok(env.values.filter((x) => /token|password|secret/i.test(x.key)).every((x) => !x.value));
});

test('Stripe raw body is mounted before the JSON parser', () => {
  const ast = sourceAST('src/app.js');
  const webhook = nodes(
    ast,
    (n) =>
      n.type === 'CallExpression' &&
      n.callee.object?.name === 'app' &&
      n.callee.property.name === 'post' &&
      n.arguments[0]?.value === '/api/v1/webhooks/stripe',
  )[0];
  const json = nodes(
    ast,
    (n) =>
      n.type === 'CallExpression' &&
      n.callee.object?.name === 'express' &&
      n.callee.property.name === 'json',
  )[0];
  assert.ok(webhook.start < json.start);
});

test('signup approval never activates maintenance', () => {
  const action = exportedAction('src/services/customers.service.js', 'reviewSignup');
  assert.equal(
    nodes(action, (n) => n.type === 'ObjectProperty' && n.key.name === 'maintenanceActive').length,
    0,
  );
});
