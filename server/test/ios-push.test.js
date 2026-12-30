// Ring phone and Get location on an iPhone: what is pushed, when it's repeated, and when that stops.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';
import { pushRequest } from '../src/apns.js';

const config = { offices: [], rules: {}, dashboardPassword: 'pw', enrollKey: 'key', chat: 'none' };
let server, base, db, service, skew = 0, pushes = [], fail = null;
before(async () => {
  db = await createDb('pglite:memory');
  const store = createStore(db);
  const notifier = { push: async (d, m) => { if (fail) throw new Error(fail); if (!d.push_token) return false; pushes.push({ id: d.id, ...m }); return true; } };
  service = createService({ store, notifier, offices: [], rules: {}, clock: () => new Date(Date.now() + skew), pushReady: true, ringEveryMs: 60 });
  const app = express();
  app.use('/api/admin', createAdminRouter({ store, service, config }));
  app.use('/api', createApiRouter({ store, service, config }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { server.closeAllConnections(); server.close(); await db.close(); });
beforeEach(() => { pushes = []; fail = null; skew = 0; });

const req = async (path, { token, body } = {}) => {
  const res = await fetch(base + path, { method: body ? 'POST' : 'GET',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Dashboard-Key': 'pw' }), 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};
let n = 0;
const enroll = async ({ push = true, platform = 'ios' } = {}) => {
  const { json } = await req('/enroll', { body: { enrollKey: 'key', platform, name: `Phone ${++n}`, model: 'iPhone15,2', hardwareId: `hw-${n}` } });
  const p = { id: json.deviceId, token: json.token };
  if (push) await req('/push-token', { token: p.token, body: { token: 'ab'.repeat(32), env: 'production' } });
  await req('/commands?locate=', { token: p.token }); // the app was opened once
  return p;
};
const dash = (p, what, on = true) => req(`/admin/devices/${p.id}/${what}`, { body: { on } });
const view = async (p) => (await req('/admin/snapshot')).json.devices.find((d) => d.id === p.id);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let i = 0; i < 200; i++) { if (await f()) return; await pause(10); } assert.fail('never happened'); };

test('iPhone ring: repeats until someone found it', async () => {
  const p = await enroll();
  assert.equal((await dash(p, 'ring')).json.device.ring.status, 'waiting');
  await until(() => pushes.length >= 1);
  const { ring: id } = (await req('/commands?locate=', { token: p.token })).json;
  assert.equal(pushes[0].data.ring, id);
  await req('/ring', { token: p.token, body: { id, state: 'ringing' } });
  assert.equal((await view(p)).ring.status, 'ringing');
  await until(() => pushes.length >= 2);
  await req('/ring', { token: p.token, body: { id, state: 'found' } });
  const count = pushes.length;
  await pause(200);
  assert.equal(pushes.length, count, 'silent once found');
  assert.equal((await view(p)).ring.status, 'found');
});

test('iPhone ring: gives up after two minutes; Stop takes the alert away', async () => {
  const p = await enroll();
  await dash(p, 'ring');
  const { ring: id } = (await req('/commands', { token: p.token })).json;
  await req('/ring', { token: p.token, body: { id, state: 'ringing' } });
  await until(async () => (await view(p)).ring.status === 'timeout');
  assert.equal(pushes.length, 5, 'one loop, also after the phone said it is ringing');
  pushes = [];
  await dash(p, 'ring');
  await until(() => pushes.length);
  await dash(p, 'ring', false);
  await until(() => pushes.some((m) => m.data.hush));
  const count = pushes.length;
  await pause(150);
  assert.equal(pushes.length, count);
});

test('iPhone ring: one that was offline starts over when it hears the first alert', async () => {
  const p = await enroll();
  await dash(p, 'ring');
  await until(() => pushes.length === 5);
  await pause(150);
  assert.equal((await view(p)).ring.status, 'waiting');
  const { ring: id } = (await req('/commands', { token: p.token })).json;
  await req('/ring', { token: p.token, body: { id, state: 'ringing' } });
  await until(() => pushes.length > 5);
  await req('/ring', { token: p.token, body: { id, state: 'found' } });
});

test('iPhone location: a silent push, again every 20 minutes until it is stopped', async () => {
  const p = await enroll();
  await dash(p, 'locate');
  await until(() => pushes.length === 1);
  assert.equal(pushes[0].title, undefined);
  await service.ios.nudge();
  assert.equal(pushes.length, 1, 'not more often than Apple allows');
  skew = 21 * 60_000;
  await service.ios.nudge();
  assert.equal(pushes.length, 2);
  const { locate: id } = (await req('/commands?locate=', { token: p.token })).json;
  await req('/location', { token: p.token, body: { id, status: 'done', lat: 1, lng: 2, accuracy: 30, at: Date.now() } });
  skew = 60 * 60_000;
  await service.ios.nudge();
  assert.equal(pushes.length, 3);
  assert.equal((await view(p)).locate.status, 'active');
  await dash(p, 'locate', false);
  await until(() => pushes.length === 4);
  assert.equal(pushes[3].data.locate, '');
  skew = 120 * 60_000;
  await service.ios.nudge();
  assert.equal(pushes.length, 4);
});

test('iPhone: says why it can\'t be reached; Android phones get no push', async () => {
  const p = await enroll({ push: false });
  assert.equal((await view(p)).pushProblem, 'no-token');
  const q = await enroll();
  assert.equal((await view(q)).pushProblem, null);
  fail = 'APNs 403: InvalidProviderToken';
  await dash(q, 'locate');
  await until(async () => (await view(q)).pushProblem === fail);
  fail = null;
  const a = await enroll({ platform: 'android' });
  await dash(a, 'ring'); await dash(a, 'locate');
  await pause(50);
  assert.equal(pushes.filter((m) => m.id === a.id).length, 0);
  assert.equal((await view(a)).pushProblem, null);
});

test('what Apple gets', () => {
  const plain = pushRequest({ title: 'T', body: 'B' });
  assert.deepEqual(plain, { payload: { aps: { alert: { title: 'T', body: 'B' }, sound: 'default', category: 'CHECK_IN' } }, headers: { 'apns-push-type': 'alert', 'apns-priority': '10' } });
  const silent = pushRequest({ wake: true, collapseId: 'locate', expires: 0, data: { locate: 'x' } });
  assert.deepEqual(silent, { payload: { locate: 'x', aps: { 'content-available': 1 } }, headers: { 'apns-push-type': 'background', 'apns-priority': '5', 'apns-collapse-id': 'locate', 'apns-expiration': '0' } });
  const ring = pushRequest({ title: 'T', body: 'B', sound: 'ring.wav', category: 'RING', urgent: true, wake: true });
  assert.equal(ring.payload.aps['interruption-level'], 'time-sensitive');
  assert.equal(ring.payload.aps.sound, 'ring.wav');
});
