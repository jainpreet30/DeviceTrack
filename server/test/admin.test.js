// Web dashboard API, exercised over real HTTP.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';
import { parseOffices } from '../src/config.js';

const config = {
  offices: parseOffices(JSON.stringify([{ id: 'A', name: 'Office A', ips: ['127.0.0.1', '::1'] }, { id: 'B', name: 'Office B', ips: ['198.51.100.0/24'] }])),
  rules: { autoReturnHours: 3, remindAfterHours: 48, missingDays: 3 },
  dashboardPassword: 'secret-pass',
  enrollKey: 'enroll-key',
  chat: 'none',
};

let server, base, store, db;

before(async () => {
  db = await createDb('pglite:memory');
  store = createStore(db);
  const service = createService({ store, offices: config.offices, rules: config.rules });
  await store.seedManualUsers([{ id: 'dev-rahul', name: 'Rahul' }]);
  const app = express();
  app.use('/api/admin', createAdminRouter({ store, service, config }));
  app.use('/api', createApiRouter({ store, service, config }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { server.close(); await db.close(); });

async function call(path, { method = 'GET', body, key = 'secret-pass', user = 'Jay' } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(key ? { 'X-Dashboard-Key': key } : {}), 'X-Dashboard-User': user, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json() };
}

test('dashboard: wrong or missing password is refused', async () => {
  assert.equal((await call('/admin/snapshot', { key: null })).status, 401);
  assert.equal((await call('/admin/snapshot', { key: 'nope' })).status, 401);
  assert.equal((await call('/admin/snapshot')).status, 200);
});

test('dashboard: full flow — developers, manual device, assign, maintenance, activity', async () => {
  // Add a developer; a second one with the same name gets its own id.
  const priya = (await call('/admin/developers', { method: 'POST', body: { name: 'Priya' } })).json.developer;
  const priya2 = (await call('/admin/developers', { method: 'POST', body: { name: 'Priya' } })).json.developer;
  assert.equal(priya.id, 'dev-priya');
  assert.equal(priya2.id, 'dev-priya-2');

  // A device without the app.
  const add = await call('/admin/devices', { method: 'POST', body: { name: 'iPhone 13', platform: 'ios', office: 'B', assetTag: 'MOB-013' } });
  assert.equal(add.status, 200);
  const id = add.json.device.id;
  assert.equal(add.json.device.tracked, false);
  assert.equal(add.json.device.stale, false, 'manual devices never count as "not seen"');
  assert.equal(add.json.device.lastOffice.name, 'Office B');
  assert.equal((await call('/admin/devices', { method: 'POST', body: { name: 'X', platform: 'windows' } })).status, 400);

  // Assign, reassign, return.
  assert.equal((await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'dev-rahul' } })).json.device.holder.name, 'Rahul');
  assert.equal((await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'dev-priya' } })).json.device.holder.name, 'Priya');
  assert.equal((await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'nobody' } })).status, 400);

  // Maintenance returns it and blocks check-outs.
  const m = await call(`/admin/devices/${id}`, { method: 'PATCH', body: { maintenance: true, notes: 'Cracked screen' } });
  assert.equal(m.json.device.status, 'maintenance');
  assert.equal(m.json.device.holder, null);
  const blocked = await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'dev-rahul' } });
  assert.equal(blocked.status, 400);
  assert.match(blocked.json.error, /maintenance/);
  await call(`/admin/devices/${id}`, { method: 'PATCH', body: { maintenance: false, name: 'iPhone 13 mini' } });

  // Deactivating a developer returns what they hold and hides them from phones.
  await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'dev-priya-2' } });
  await call('/admin/developers/dev-priya-2', { method: 'PATCH', body: { active: false } });
  const snap = (await call('/admin/snapshot')).json;
  const dev = snap.devices.find((d) => d.id === id);
  assert.equal(dev.status, 'available');
  assert.equal(dev.name, 'iPhone 13 mini');
  assert.equal(dev.notes, 'Cracked screen');
  assert.ok(!(await store.listActiveUsers()).some((u) => u.id === 'dev-priya-2'));
  const inactive = await call(`/admin/devices/${id}/checkout`, { method: 'POST', body: { userId: 'dev-priya-2' } });
  assert.match(inactive.json.error, /no longer an active developer/);

  // Activity log has everything, newest first, with who did it.
  const actions = snap.events.map((e) => e.action);
  for (const a of ['added', 'checkout', 'return', 'edited', 'developer']) assert.ok(actions.includes(a), `log has ${a}`);
  const firstCheckout = snap.events.filter((e) => e.action === 'checkout').at(-1);
  assert.equal(firstCheckout.user_name, 'Rahul');
  assert.equal(firstCheckout.actor, 'dashboard: Jay');
  assert.ok(snap.events.some((e) => e.action === 'edited' && /moved to maintenance/.test(e.detail)));

  // Remove: gone from the list, still in the log.
  assert.equal((await call(`/admin/devices/${id}`, { method: 'DELETE' })).status, 200);
  const after = (await call('/admin/snapshot')).json;
  assert.ok(!after.devices.some((d) => d.id === id));
  assert.ok(after.events.some((e) => e.action === 'removed' && e.device_name === 'iPhone 13 mini'));
});

test('dashboard: phones with the app are logged too, and their office cannot be set by hand', async () => {
  const enroll = await fetch(`${base}/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollKey: 'enroll-key', platform: 'android', name: 'Pixel 4a', hardwareId: 'hw-1' }),
  }).then((r) => r.json());
  const res = await fetch(`${base}/checkout`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${enroll.token}` },
    body: JSON.stringify({ userId: 'dev-rahul' }),
  });
  assert.equal(res.status, 200);
  const snap = (await call('/admin/snapshot')).json;
  const d = snap.devices.find((x) => x.id === enroll.deviceId);
  assert.equal(d.office.name, 'Office A');
  assert.equal(d.tracked, true);
  assert.ok(!('token_hash' in d) && !('last_ip' in d) && !('push_token' in d), 'no secrets or IPs in the dashboard data');
  assert.ok(snap.events.some((e) => e.action === 'enrolled' && e.device_id === d.id));
  assert.ok(snap.events.some((e) => e.action === 'checkout' && e.device_id === d.id && e.actor === 'phone'));
  assert.equal((await call(`/admin/devices/${d.id}`, { method: 'PATCH', body: { office: 'B' } })).status, 400);
});

test('dashboard: off when DASHBOARD_PASSWORD is empty', async () => {
  const app = express();
  app.use('/api/admin', createAdminRouter({ store, service: null, config: { ...config, dashboardPassword: '' } }));
  const s = await new Promise((resolve) => { const x = app.listen(0, '127.0.0.1', () => resolve(x)); });
  const res = await fetch(`http://127.0.0.1:${s.address().port}/api/admin/snapshot`, { headers: { 'X-Dashboard-Key': '' } });
  s.close();
  assert.equal(res.status, 503);
});

test('chat sync does not deactivate developers added by hand', async () => {
  await store.replaceUsers([{ id: 'MM1', name: 'From Mattermost' }]);
  const active = (await store.listActiveUsers()).map((u) => u.id);
  assert.ok(active.includes('MM1'));
  assert.ok(active.includes('dev-rahul'));
});

test('hand-added devices are described by their set office, not as "away"', async () => {
  const { locationText } = await import('../src/format.js');
  assert.equal(locationText({ tracked: false, office: null, last_office: 'B' }, config.offices), 'Office B');
  assert.equal(locationText({ tracked: true, office: null, last_office: 'B' }, config.offices), 'away from office (last in Office B)');
});

test('phone: "my name is not listed" adds the developer, checks out, and shows on the dashboard', async () => {
  const enroll = await (await fetch(`${base}/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollKey: 'enroll-key', platform: 'android', name: 'Galaxy A52', hardwareId: 'hw-new' }),
  })).json();
  const phone = (body) => fetch(`${base}/checkout-new`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${enroll.token}` },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));

  const r = await phone({ name: '  Meera   Shah ' });
  assert.equal(r.status, 200);
  assert.equal(r.json.holder.name, 'Meera Shah');
  assert.ok(r.json.users.some((u) => u.name === 'Meera Shah'), 'the phone list includes the new name');

  // Same name again (any case) reuses the developer instead of making a duplicate.
  const again = await phone({ name: 'meera shah' });
  assert.equal(again.json.holder.id, r.json.holder.id);

  const snap = (await call('/admin/snapshot')).json;
  assert.equal(snap.developers.filter((d) => d.name === 'Meera Shah').length, 1);
  assert.equal(snap.devices.find((d) => d.id === enroll.deviceId).holder.name, 'Meera Shah');
  assert.ok(snap.events.some((e) => e.action === 'developer' && e.user_name === 'Meera Shah' && e.actor === 'phone'));

  // Empty names and turned-off developers are refused.
  assert.equal((await phone({ name: ' ' })).status, 400);
  await call(`/admin/developers/${r.json.holder.id}`, { method: 'PATCH', body: { active: false } });
  const off = await phone({ name: 'Meera Shah' });
  assert.equal(off.status, 400);
  assert.match(off.json.error, /turned off/);
});

test('phone: returning with an office keeps the phone there until office Wi-Fi says otherwise', async () => {
  const enroll = await (await fetch(`${base}/enroll`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enrollKey: 'enroll-key', platform: 'android', name: 'Moto G', hardwareId: 'hw-ret' }),
  })).json();
  const phone = (path, body = {}) => fetch(`${base}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${enroll.token}` },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json() }));

  assert.deepEqual(enroll.state.offices.map((o) => o.id), ['A', 'B'], 'the phone gets the list to pick from');
  await phone('/checkout', { userId: 'dev-rahul' });
  assert.equal((await phone('/return', { office: 'nope' })).status, 400);
  const r = await phone('/return', { office: 'B' });
  assert.equal(r.status, 200);
  assert.equal(r.json.holder, null);
  assert.equal(r.json.office.id, 'B', 'the chosen office beats the Wi-Fi seen at that moment');

  const snap = (await call('/admin/snapshot')).json;
  assert.equal(snap.devices.find((d) => d.id === enroll.deviceId).lastOffice.name, 'Office B');
  assert.ok(snap.events.some((e) => e.action === 'return' && e.device_id === enroll.deviceId && /Office B/.test(e.detail)));

  // Later the phone reports from office A's Wi-Fi: the network wins.
  assert.equal((await phone('/heartbeat')).json.office.id, 'A');
});

test('phone: a new developer picks an office while checking out', async () => {
  const { token } = (await call('/enroll', { method: 'POST', key: null, body: { enrollKey: 'enroll-key', platform: 'android', name: 'Office phone' } })).json;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  assert.equal((await post('/checkout-new', { name: 'Office Newcomer', office: 'nope' })).status, 400);
  assert.equal(await store.findUserByName('Office Newcomer'), null); // refused: nobody was added
  const ok = await post('/checkout-new', { name: 'Office Newcomer', office: 'B' });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.users.find((u) => u.name === 'Office Newcomer').office, 'B');
});

test('names: too long is refused, and people with long names from before can still be picked', async () => {
  const { token } = (await call('/enroll', { method: 'POST', key: null, body: { enrollKey: 'enroll-key', platform: 'android', name: 'Limits phone' } })).json;
  const post = async (path, body) => {
    const r = await fetch(base + path, { method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  // Added when names could be 60 long: the id is longer than 40, which used to be cut short ("Unknown developer").
  const long = 'Someone With A Really Very Long Name That Goes On And On';
  const id = 'dev-someone-with-a-really-very-long-name-that-goes-on-and-on';
  await store.seedManualUsers([{ id, name: long }]);
  const picked = await post('/checkout', { userId: id });
  assert.equal(picked.status, 200);
  assert.equal(picked.json.holder.name, long);
  assert.equal((await post('/checkout-new', { name: long })).status, 200); // reused, not refused

  const tooLong = await post('/checkout-new', { name: 'x'.repeat(41) });
  assert.equal(tooLong.status, 400);
  assert.match(tooLong.json.error, /up to 40 characters/);
  for (const bad of ['😊Tester', '<b>Bob</b>', '1234']) assert.equal((await post('/checkout-new', { name: bad })).status, 400, bad);
  for (const good of ["Renée O'Brien-Smith", 'प्रीति शर्मा', 'QA 2 (Night)']) assert.equal((await post('/checkout-new', { name: good })).status, 200, good);
  const exact = await post('/checkout-new', { name: 'Y'.repeat(40) });
  assert.equal(exact.json.holder.name, 'Y'.repeat(40));

  assert.equal((await call('/admin/developers', { method: 'POST', body: { name: 'x'.repeat(41) } })).status, 400);
  assert.equal((await call('/admin/devices', { method: 'POST', body: { name: 'x'.repeat(61), platform: 'ios' } })).status, 400);
  assert.equal((await call(`/admin/developers/${id}`, { method: 'PATCH', body: { name: long, active: true } })).status, 200); // unchanged long name is fine
});
