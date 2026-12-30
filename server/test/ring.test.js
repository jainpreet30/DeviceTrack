// Ring phone and the Wi-Fi setting, over real HTTP like the phone and the dashboard do it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';

const config = { offices: [], rules: {}, dashboardPassword: 'pw', enrollKey: 'key', chat: 'none' };
let server, base, db, service, skew = 0;

before(async () => {
  db = await createDb('pglite:memory');
  const store = createStore(db);
  service = createService({ store, offices: [], rules: {}, clock: () => new Date(Date.now() + skew) });
  const app = express();
  app.use('/api/admin', createAdminRouter({ store, service, config }));
  app.use('/api', createApiRouter({ store, service, config }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { server.closeAllConnections(); server.close(); await db.close(); });

const req = async (path, { token, method = 'GET', body, signal } = {}) => {
  const res = await fetch(base + path, { method, signal,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Dashboard-Key': 'pw' }), 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};
let n = 0;
const enroll = async (platform = 'android') => {
  const { json } = await req('/enroll', { method: 'POST', body: { enrollKey: 'key', platform, name: `Phone ${++n}`, hardwareId: `hw-${n}` } });
  return { id: json.deviceId, token: json.token, state: json.state };
};
const listen = (p, q = '', signal) => req(`/commands?wait=20&${q}`, { token: p.token, signal });
const ring = (p, on = true) => req(`/admin/devices/${p.id}/ring`, { method: 'POST', body: { on } });
const view = async (p) => (await req('/admin/snapshot')).json.devices.find((d) => d.id === p.id);
const until = async (f) => { for (let i = 0; i < 100; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 10)); } assert.fail('never happened'); };
const online = (p) => until(() => service.ring.online(p.id));

test('ring: reaches a listening phone at once, and the dashboard follows along', async () => {
  const p = await enroll();
  assert.equal((await view(p)).ring.supported, false);
  assert.equal((await ring(p)).status, 400, 'an older app has to be updated first');

  const open = listen(p);
  await online(p);
  const t = Date.now();
  assert.equal((await ring(p)).json.device.ring.status, 'waiting');
  try { skew = 12 * 1000; assert.equal((await view(p)).ring.online, false, 'no answer: its connection was dead'); } finally { skew = 0; }
  const id = (await open).json.ring;
  assert.ok(id && Date.now() - t < 1000);

  await req('/ring', { token: p.token, method: 'POST', body: { id, state: 'ringing' } });
  assert.equal((await view(p)).ring.status, 'ringing');
  const next = listen(p, `ring=${id}`); // already knows: stays open
  await until(() => service.ring.online(p.id));
  await req('/ring', { token: p.token, method: 'POST', body: { id, state: 'found' } });
  assert.equal((await view(p)).ring.status, 'found');
  service.ring.poke(p.id);
  assert.equal((await next).json.ring, null);

  const log = (await req('/admin/snapshot')).json.events.filter((e) => e.action === 'ring').map((e) => e.detail);
  assert.deepEqual(log, ['found', 'ringing it to find it']);
});

test('ring: Stop on the dashboard reaches the phone, and late reports change nothing', async () => {
  const p = await enroll();
  await req('/commands', { token: p.token });
  await ring(p);
  const id = (await listen(p)).json.ring; // offline when it was clicked: hears it when it connects
  const open = listen(p, `ring=${id}`);
  await online(p);
  assert.equal((await ring(p, false)).json.device.ring.status, 'stopped');
  assert.equal((await open).json.ring, null);
  await req('/ring', { token: p.token, method: 'POST', body: { id, state: 'found' } });
  assert.equal((await view(p)).ring.status, 'stopped');
  assert.equal((await req('/ring', { token: p.token, method: 'POST', body: { id, state: 'x' } })).status, 400);
});

test('ring: gives up when the phone stays offline, or never says how it ended', async () => {
  const p = await enroll();
  await req('/commands', { token: p.token });
  await ring(p);
  try {
    skew = 31 * 60 * 1000;
    assert.equal((await view(p)).ring.status, 'expired');
    assert.equal((await req('/state', { token: p.token })).json.ring, null);
  } finally { skew = 0; }
  await ring(p);
  const id = (await req('/state', { token: p.token })).json.ring; // the normal answers carry it too
  await req('/ring', { token: p.token, method: 'POST', body: { id, state: 'ringing' } });
  try { skew = 4 * 60 * 1000; assert.equal((await view(p)).ring.status, 'timeout'); } finally { skew = 0; }
});

test('ring: a phone that hangs up is no longer listening', async () => {
  const p = await enroll();
  const c = new AbortController();
  const open = listen(p, '', c.signal).catch(() => {});
  await online(p);
  c.abort(); await open;
  try { await new Promise((r) => setTimeout(r, 50)); skew = 60 * 1000; assert.equal((await view(p)).ring.online, false); } finally { skew = 0; }
});

test('Wi-Fi after a return: stays on unless switched, and the phone hears about it', async () => {
  const p = await enroll();
  assert.equal(p.state.wifiOffAfterReturn, false);
  const open = listen(p, 'wifiOff=0');
  await online(p);
  assert.equal((await req(`/admin/devices/${p.id}`, { method: 'PATCH', body: { wifiOff: true } })).json.device.wifiOff, true);
  assert.equal((await open).json.wifiOffAfterReturn, true);
  // Other edits leave it alone.
  await req(`/admin/devices/${p.id}`, { method: 'PATCH', body: { notes: 'x' } });
  assert.equal((await view(p)).wifiOff, true);

  const ios = await enroll('ios');
  assert.equal((await ring(ios)).status, 400);
  assert.equal((await req(`/admin/devices/${ios.id}`, { method: 'PATCH', body: { wifiOff: true } })).status, 400);
});

test('returned or given away on the dashboard: the phone hears at once', async () => {
  const p = await enroll();
  await createStore(db).seedManualUsers([{ id: 'dev-h', name: 'Hana' }]);
  const says = (holder) => listen(p, `wifiOff=0&holder=${holder}`);
  const free = says('');
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await req(`/admin/devices/${p.id}/checkout`, { method: 'POST', body: { userId: 'dev-h' } })).status, 200);
  assert.equal((await free).json.holder, 'dev-h');
  const held = says('dev-h');
  await new Promise((r) => setTimeout(r, 100));
  await req(`/admin/devices/${p.id}/return`, { method: 'POST' });
  assert.equal((await held).json.holder, '');
  assert.equal('holder' in (await listen(p, 'wifiOff=1')).json, false, 'older apps are not told');
});
