import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { Buffer } from 'node:buffer';
import wrapper from '../cloudflare/worker.mjs';
import { openDatabase } from '../scripts/local-db.mjs';

const DASHBOARD_PASSWORD = 'test-only-dashboard-password';
const INGEST_TOKEN = 'a'.repeat(64);
const basic = 'Basic ' + Buffer.from('drypilot:' + DASHBOARD_PASSWORD).toString('base64');
const bearer = 'Bearer ' + INGEST_TOKEN;
const sample = {
 deviceId: 'drypilot-01', bootId: 'cloudflare-test', sequence: 1, uptimeMs: 1000,
 dhtValid: true, temperatureC: 24.5, humidityPct: 75, contact: 'dry',
 coverCommand: 'open', waterRaw: 1, rssiDbm: -40, servoMoving: false, buzzerActive: false,
};
function request(path, auth, method = 'GET') {
 const headers = new Headers();
 if (auth) headers.set('Authorization', auth);
 if (method === 'POST') headers.set('Content-Type', 'application/json');
 return new Request('https://drypilot.example.test' + path, {
  method, headers, body: method === 'POST' ? JSON.stringify(sample) : undefined,
 });
}

test('standalone dashboard and APIs stay closed until secrets are active', async () => {
 const r = await wrapper.fetch(request('/'), { DASHBOARD_PASSWORD });
 assert.equal(r.status, 503);
 for (const path of ['/', '/app.js', '/api/dashboard', '/api/export']) {
  const response = await wrapper.fetch(request(path), { DASHBOARD_PASSWORD, INGEST_TOKEN });
  assert.equal(response.status, 401);
  assert.match(response.headers.get('WWW-Authenticate'), /^Basic/);
 }
});

test('browser credentials and device credentials are limited to their own routes', async () => {
 const DB = openDatabase();
 const env = { DASHBOARD_PASSWORD, INGEST_TOKEN, DB };
 try {
  assert.equal((await wrapper.fetch(request('/api/status', bearer), env)).status, 401);
  assert.equal((await wrapper.fetch(request('/api/telemetry', basic, 'POST'), env)).status, 401);
  assert.equal((await wrapper.fetch(request('/api/telemetry', bearer, 'POST'), env)).status, 200);
  const page = await wrapper.fetch(request('/', basic), env);
  assert.equal(page.status, 200);
  const status = await wrapper.fetch(request('/api/status', basic), env);
  const { latest } = await status.json();
  assert.equal(latest.temperature_c, 24.5);
 } finally {
  DB.close();
 }
});
