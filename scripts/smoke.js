import 'dotenv/config';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import assert from 'node:assert/strict';

const reservation = createServer();
await new Promise((resolve, reject) => {
  reservation.once('error', reject);
  reservation.listen(0, '127.0.0.1', resolve);
});
const freePort = reservation.address().port;
await new Promise((resolve) => reservation.close(resolve));

const child = spawn(process.execPath, ['src/server.js'], {
  env: {
    ...process.env,
    PORT: String(freePort),
    AUTO_ASSIGN_CRON_ENABLED: 'false',
    AUTO_VISIT_GENERATION_ENABLED: 'false',
    AUTO_HOUSEKEEPING_ENABLED: 'false',
  },
  windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'],
});
// Never echo child output: driver/provider errors may contain connection details.
child.stderr.on('data', () => {});
try {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error('Startup timed out; run npm run doctor.')),
      20000,
    );
    let output = '';
    const failed = () => {
      clearTimeout(timer);
      reject(new Error('Server stopped before readiness; run npm run doctor.'));
    };
    child.once('error', failed);
    child.once('exit', failed);
    child.stdout.on('data', (chunk) => {
      output += chunk.toString();
      const match = output.match(/http:\/\/localhost:(\d+)/);
      if (match) {
        clearTimeout(timer);
        child.removeListener('exit', failed);
        resolve(Number(match[1]));
      }
    });
  });
  const base = `http://127.0.0.1:${port}`;
  const health = await fetch(base + '/health');
  assert.equal(health.status, 200);
  assert.equal((await health.json()).service, 'pure-pool-api');
  const blocked = await fetch(base + '/api/v1/dashboard/overview');
  assert.equal(blocked.status, 401);
  const login = await fetch(base + '/api/v1/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: process.env.ADMIN_EMAIL, password: process.env.ADMIN_PASSWORD }),
  });
  assert.equal(
    login.status,
    200,
    'Admin login failed. Existing accounts are never overwritten by setup.',
  );
  const { data } = await login.json();
  const headers = { Authorization: `Bearer ${data.accessToken}` };
  assert.equal(data.user.role, 'ADMIN');
  assert.equal((await fetch(base + '/api/v1/dashboard/overview', { headers })).status, 200);
  const catalog = await fetch(base + '/api/v1/catalog', { headers });
  assert.equal(catalog.status, 200);
  assert.ok((await catalog.json()).meta.total >= 12);
  // Read-only checks of the Back Office screens against the real data.
  for (const path of [
    '/dashboard/navigation-counts',
    '/customers',
    '/signups',
    '/schedule/board',
    '/schedule/calendar',
    '/visits?limit=5',
    '/visit-reports?limit=5',
    '/technicians',
    '/quotes',
    '/contracts',
    '/invoices',
    '/invoices/summary',
    '/service-requests',
    '/incidents',
    '/pool-corrections',
    '/pending-charges',
    '/conversations',
    '/notifications',
    '/settings/policies',
    '/catalog/field',
    '/plans',
  ]) {
    const response = await fetch(base + '/api/v1' + path, { headers });
    assert.equal(response.status, 200, path + ' returned ' + response.status);
  }
  console.log(
    'Live startup, health, authorization, admin login, dashboard, catalog and 21 back-office screens: PASS',
  );
} catch (error) {
  console.error(`Smoke check failed: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (child.exitCode === null) {
    const stopped = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await stopped;
  }
}
