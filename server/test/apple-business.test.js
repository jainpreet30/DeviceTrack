// Apple Business mode: the server says when, the app locks itself.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';
import { createAppleBusiness } from '../src/apple-business.js';
import { loadConfig } from '../src/config.js';

const config = { offices: [], rules: { autoReturnHours: 2, missingDays: 3 }, dashboardPassword: 'pw', enrollKey: 'ek', chat: 'none' };
let db, store, service, web, base, now = new Date(), device, token;

before(async () => {
  db = await createDb('pglite:memory');
  store = createStore(db);
  service = createService({ store, mdm: createAppleBusiness({ store, bundleId: 'com.acme.dt' }), offices: [], rules: config.rules, clock: () => now });
  await store.seedManualUsers([{ id: 'dev-a', name: 'Asha' }]);
  ({ device, token } = await store.enrollDevice({ name: 'iPhone', platform: 'ios', hardwareId: 'h' }));
  const a = express();
  a.use('/api/admin', createAdminRouter({ store, service, config }));
  a.use('/api', createApiRouter({ store, service, config }));
  await new Promise((r) => { web = a.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${web.address().port}/api`;
});
after(async () => { web.close(); await db.close(); });

async function call(path, headers, body) {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET', headers: { ...headers, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const text = await res.text();
  await new Promise((r) => setTimeout(r, 40)); // the service doesn't wait for this
  return { status: res.status, text, json: text.startsWith('{') ? JSON.parse(text) : null };
}
const app = async (p, body) => { const r = await call(p, { Authorization: `Bearer ${token}` }, body); assert.equal(r.status, 200, r.text); return r.json; };
const dash = (p, body) => call(`/admin${p}`, { 'X-Dashboard-Key': 'pw' }, body);
const view = async () => (await dash('/snapshot')).json.devices.find((d) => d.id === device.id).mdm;

test('apple business: off until turned on for the device', async () => {
  assert.equal((await app('/state')).lockWhenFree, false);
  assert.equal((await dash(`/devices/${device.id}/unlock`, {})).status, 400);
  assert.equal((await dash(`/devices/${device.id}/self-lock`, { on: true })).status, 200);
  assert.equal((await app('/state')).lockWhenFree, true);
});

test('apple business: return, lock, check-in; a failed lock is shown and then cleared', async () => {
  await app('/checkout', { userId: 'dev-a' });
  await app('/return', {});
  await app('/lock-state', { locked: false });
  assert.match((await view()).error, /supervised/);
  await app('/lock-state', { locked: true });
  assert.deepEqual([(await view()).locked, (await view()).error], [true, null]);
  await app('/checkout', { userId: 'dev-a' });
  await app('/lock-state', { locked: true }); // arrives late: someone has it by now
  assert.equal((await view()).locked, false);
});

test('apple business: after 2 hours it is returned, and locks when the app is opened', async () => {
  await app('/heartbeat', { inUse: true });
  now = new Date(now.getTime() + 3 * 3600 * 1000);
  await service.runRules();
  const s = await app('/state');
  assert.deepEqual([s.holder, s.lockWhenFree], [null, true]);
});

test('apple business: opened on the dashboard until the next check-in; maintenance and turning off let go', async () => {
  await dash(`/devices/${device.id}/unlock`, {});
  assert.equal((await app('/state')).lockWhenFree, false);
  await app('/checkout', { userId: 'dev-a' });
  assert.equal((await app('/return', {})).lockWhenFree, true);
  await store.updateDevice(device.id, { maintenance: true });
  assert.equal((await app('/state')).lockWhenFree, false);
  await store.updateDevice(device.id, { maintenance: false });
  await dash(`/devices/${device.id}/self-lock`, { on: false });
  assert.equal((await app('/state')).lockWhenFree, false);
});

test('apple business: the permission profile names only our app, and needs the password', async () => {
  const p = await dash('/ios-lock-profile');
  assert.match(p.text, /autonomousSingleAppModePermittedAppIDs<\/key><array><string>com\.acme\.dt<\/string><\/array>/);
  assert.equal((await call('/admin/ios-lock-profile', {})).status, 401);
  assert.throws(() => createAppleBusiness({ store, bundleId: '' }).permissionProfile(), /IOS_BUNDLE_ID/);
  assert.equal((await dash(`/devices/${device.id}/mdm-profile`)).status, 400);
});

test('apple business: settings', () => {
  assert.equal(loadConfig({}).iosLock, '');
  assert.equal(loadConfig({ MDM_URL: 'http://x' }).iosLock, 'own-mdm');
  assert.equal(loadConfig({ IOS_LOCK: 'Apple-Business' }).iosLock, 'apple-business');
  assert.throws(() => loadConfig({ IOS_LOCK: 'x' }), /IOS_LOCK/);
});
