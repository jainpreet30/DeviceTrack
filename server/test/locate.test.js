// "Get location" over real HTTP, like the phone and the dashboard do it.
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

const req = async (path, { token, body, method = body ? 'POST' : 'GET' } = {}) => {
  const res = await fetch(base + path, { method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : { 'X-Dashboard-Key': 'pw', 'X-Dashboard-User': 'Jay' }), 'Content-Type': 'application/json' },
    body: body && JSON.stringify(body) });
  return { status: res.status, json: await res.json() };
};
let n = 0;
const enroll = async (platform = 'android') => {
  const { json } = await req('/enroll', { body: { enrollKey: 'key', platform, name: `Phone ${++n}`, hardwareId: `hw-${n}` } });
  return { id: json.deviceId, token: json.token };
};
const ask = (p, on = true) => req(`/admin/devices/${p.id}/locate`, { body: { on } });
const answer = (p, body) => req('/location', { token: p.token, body });
const view = async (p) => (await req('/admin/snapshot')).json.devices.find((d) => d.id === p.id).locate;
const BSSID = 'aa:bb:cc:00:11:22';

test('location: asked, heard at once, answered', async () => {
  const p = await enroll();
  assert.equal((await ask(p)).status, 400, 'an older app has to be updated first');
  const open = req('/commands?wait=20&locate=', { token: p.token });
  for (let i = 0; i < 100 && !(await view(p)).supported; i++) await new Promise((r) => setTimeout(r, 10));
  const t = Date.now();
  assert.equal((await ask(p)).json.device.locate.status, 'waiting');
  const id = (await open).json.locate;
  assert.ok(id && Date.now() - t < 1000);

  const at = Date.now() - 60_000;
  assert.equal((await answer(p, { id, status: 'done', lat: 12.5, lng: -77.25, accuracy: 18, at, bssid: BSSID.toUpperCase(), ssid: 'Office', wifiAt: at })).status, 200);
  const v = await view(p);
  assert.equal(v.status, 'done');
  assert.deepEqual(v.place, { lat: 12.5, lng: -77.25, accuracy: 18, at: new Date(at).toISOString() });
  assert.equal(v.wifi.bssid, BSSID);
  assert.equal((await req('/state', { token: p.token })).json.locate, null);

  // A late or repeated answer changes nothing.
  await answer(p, { id, status: 'done', lat: 1, lng: 1 });
  assert.equal((await view(p)).place.lat, 12.5);

  const log = (await req('/admin/snapshot')).json.events.filter((e) => e.action === 'location');
  assert.equal(log.length, 1);
  assert.match(log[0].actor, /Jay/);
  assert.doesNotMatch(JSON.stringify(log), /12\.5/, 'places are not kept in the log');
});

test('location: problems are shown, and the last known place stays', async () => {
  const p = await enroll();
  await req('/commands?locate=', { token: p.token });
  const round = async (body) => { await ask(p); const { locate: id } = (await req('/state', { token: p.token })).json; return answer(p, { id, ...body }); };
  await round({ status: 'done', lat: 10, lng: 20, at: Date.now() + 9e6 });
  assert.ok(new Date((await view(p)).place.at) <= new Date(), 'never in the future');
  await round({ status: 'off', switchedOn: false });
  assert.equal((await view(p)).status, 'waiting', 'it keeps trying');
  assert.equal((await view(p)).problem, 'off');
  assert.equal((await view(p)).place.lat, 10);
  await round({ status: 'failed', switchedOn: true });
  const { locate: same } = (await req('/state', { token: p.token })).json;
  await answer(p, { id: same, status: 'failed', switchedOn: true, lat: 11, lng: 21, at: Date.now() - 3600_000 });
  assert.equal((await view(p)).place.lat, 10, 'an older place is no news');
  const log = (await req('/admin/snapshot')).json.events.filter((e) => e.device_id === p.id && e.actor === 'phone' && e.action === 'location');
  assert.deepEqual(log.map((e) => e.detail), ['location was off: switched on to answer, then off again']);
  assert.equal((await round({ status: 'done', lat: 200, lng: 1 })).status, 400);
  assert.equal((await round({ status: 'done' })).status, 400);
  assert.equal((await round({ status: 'nonsense' })).status, 400);
  assert.equal((await view(p)).status, 'waiting');
  // The same request works out in the end.
  const { locate: id } = (await req('/state', { token: p.token })).json;
  await answer(p, { id, status: 'failed' });
  assert.equal((await req('/state', { token: p.token })).json.locate, id);
  await answer(p, { id, status: 'done', lat: 30, lng: 40, at: Date.now() });
  const v = await view(p);
  assert.deepEqual([v.status, v.problem, v.place.lat], ['done', null, 30]);
  await ask(p);
  assert.equal((await ask(p, false)).json.device.locate.status, null);
});

test('location: an offline phone is asked however late it connects; older apps are left alone', async () => {
  const p = await enroll();
  await req('/commands?locate=', { token: p.token });
  await ask(p);
  try {
    skew = 30 * 24 * 3600_000;
    assert.equal((await view(p)).status, 'waiting');
    assert.ok((await req('/state', { token: p.token })).json.locate);
  } finally { skew = 0; }
  // An app from before this feature keeps waiting quietly instead of being answered over and over.
  const t = Date.now();
  await req('/commands?wait=1&wifiOff=0', { token: p.token });
  assert.ok(Date.now() - t >= 900);
  const ios = await enroll('ios');
  assert.equal((await ask(ios)).status, 400);
});

test('Wi-Fi points: a name counts for every phone seen there', async () => {
  const [a, b] = [await enroll(), await enroll()];
  for (const p of [a, b]) {
    await req('/commands?locate=', { token: p.token });
    await ask(p);
    const { locate: id } = (await req('/state', { token: p.token })).json;
    await answer(p, { id, status: 'failed', bssid: BSSID, ssid: 'Office' });
  }
  const name = (body) => req(`/admin/devices/${a.id}/wifi-point`, { body });
  assert.equal((await name({ bssid: 'aa:aa:aa:aa:aa:aa', name: 'X' })).status, 400);
  assert.equal((await name({ bssid: BSSID, name: 'x'.repeat(61) })).status, 400);
  assert.equal((await name({ bssid: BSSID, name: 'Office 305, meeting room' })).status, 200);
  assert.equal((await view(b)).wifi.name, 'Office 305, meeting room');
  await name({ bssid: BSSID, name: '' });
  assert.equal((await view(b)).wifi.name, null);
});
