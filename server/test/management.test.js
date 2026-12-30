// Projects, accounts and roles, lost and offline phones, the Wi-Fi switch, late and repeated actions, reports.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { alertsFor, createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';
import { compareVersions, parseInfo } from '../src/info.js';
import { createLimiter } from '../src/auth.js';

const MIN = 60 * 1000, HOUR = 60 * MIN;
const config = { offices: [], rules: { autoReturnHours: 2, remindAfterHours: 48, missingDays: 3 }, dashboardPassword: 'shared-pass', enrollKey: 'first-key', chat: 'none' };
let server, base, store, db, service;

before(async () => {
  db = await createDb('pglite:memory');
  store = createStore(db);
});
after(async () => { server?.close(); await db.close(); });
beforeEach(async () => {
  server?.close();
  await db.exec('truncate devices, sessions, users, projects, project_members, phone_actions, dashboard_accounts, dashboard_sessions, events, kv cascade');
  await store.seedManualUsers([{ id: 'dev-a', name: 'Asha' }, { id: 'dev-b', name: 'Ben' }]);
  service = createService({ store, rules: config.rules });
  const app = express();
  app.use('/api/admin', createAdminRouter({ store, service, config }));
  app.use('/api', createApiRouter({ store, service, config }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

async function call(path, body, headers = {}, method = body === undefined ? 'GET' : 'POST') {
  const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, ...(await res.json()) };
}
const KEY = { 'X-Dashboard-Key': 'shared-pass', 'X-Dashboard-User': 'Jay' };
const admin = (path, body, method) => call(`/admin${path}`, body, KEY, method);
async function phone(platform = 'android', hw = 'hw-1') {
  const e = await call('/enroll', { enrollKey: 'first-key', platform, name: `Test ${platform}`, hardwareId: hw });
  const auth = { Authorization: `Bearer ${e.token}` };
  return { id: e.deviceId, state: e.state, send: (path, body, info) => call(path, body, { ...auth, ...(info ? { 'X-DT-Info': JSON.stringify(info) } : {}) }) };
}
const projectOf = (s, user) => s.users.find((u) => u.id === user).project;

test('projects: optional, remembered per person, and made while checking in', async () => {
  const p = await phone();
  let s = await p.send('/checkout', { userId: 'dev-a', projectName: '  Alpha ' });
  assert.equal(s.holder.project.name, 'Alpha');
  const alpha = s.holder.project.id;
  s = await p.send('/checkout', { userId: 'dev-b', projectName: 'Beta' });
  assert.equal(projectOf(s, 'dev-a'), alpha);
  assert.notEqual(projectOf(s, 'dev-b'), alpha);
  assert.deepEqual(s.projects.map((x) => x.name), ['Alpha', 'Beta']);

  // No project, on purpose: fine, and the last one is still suggested next time.
  s = await p.send('/checkout', { userId: 'dev-a', projectId: '' });
  assert.equal(s.holder.name, 'Asha');
  assert.equal(s.holder.project, null);
  assert.equal(projectOf(s, 'dev-a'), alpha);
  // App versions without projects.
  s = await p.send('/checkout', { userId: 'dev-b' });
  assert.equal(s.holder.name, 'Ben');

  // The same name in other letters is the same project.
  s = await p.send('/checkout', { userId: 'dev-a', projectName: 'ALPHA' });
  assert.equal(s.holder.project.id, alpha);

  // While holding it.
  s = await p.send('/project', { userId: 'dev-a', projectName: 'Beta' });
  assert.equal(s.holder.project.name, 'Beta');
  s = await p.send('/project', { userId: 'dev-b', projectId: alpha });
  assert.equal(s.holder.project.name, 'Beta', 'someone else has it by now: nothing changes');
});

test('projects: archived or unknown ones never stop a check-in', async () => {
  const p = await phone();
  let s = await p.send('/checkout', { userId: 'dev-a', projectName: 'Old' });
  const id = s.holder.project.id;
  await admin(`/projects/${id}`, { archived: true }, 'PATCH');
  s = await p.send('/state');
  assert.deepEqual(s.projects, []);
  assert.equal(projectOf(s, 'dev-a'), null);
  s = await p.send('/checkout', { userId: 'dev-b', projectId: id }); // chosen while offline, before it was archived
  assert.equal(s.holder.project.name, 'Old');
  s = await p.send('/checkout', { userId: 'dev-a', projectId: '9999' });
  assert.equal(s.holder.name, 'Asha');
  assert.equal(s.holder.project, null);
  const h = await admin(`/projects/${id}/history`);
  assert.equal(h.sessions.length, 2, 'its history stays');
});

test('projects: managed on the dashboard; someone assigned to one gets it suggested', async () => {
  const p = await phone();
  const { project } = await admin('/projects', { name: 'Gamma' });
  assert.equal((await admin('/projects', { name: 'gamma' })).status, 400);
  await admin(`/projects/${project.id}`, { name: 'Gamma 2', members: ['dev-b', 'nobody'] }, 'PATCH');
  const s = await p.send('/state');
  assert.equal(projectOf(s, 'dev-b'), String(project.id));
  assert.equal(projectOf(s, 'dev-a'), null);
  assert.deepEqual((await admin('/snapshot')).projects[0].members, ['dev-b']);
  await admin(`/devices/${p.id}/checkout`, { userId: 'dev-a', projectId: project.id });
  assert.equal((await admin('/snapshot')).devices[0].project.name, 'Gamma 2');
});

test('phones may be stopped from adding projects', async () => {
  const d = (await phone()).id;
  const strict = createService({ store, rules: config.rules, phonesAddProjects: false });
  await strict.checkout(d, 'dev-a', 'app', { project: { name: 'Nope' } });
  assert.equal((await store.getDevice(d)).holder_name, 'Asha');
  assert.equal((await store.listProjects()).length, 0);
});

test('accounts: the first one ends the shared password; roles are enforced by the server', async () => {
  const p = await phone();
  assert.equal((await call('/admin/login')).accounts, false);
  const shared = (await call('/admin/login', { username: 'Jay', password: 'shared-pass' })).token;
  const as = (token) => (path, body, method) => call(`/admin${path}`, body, { Authorization: `Bearer ${token}` }, method);
  assert.equal((await as(shared)('/accounts', { username: 'dev', name: 'Dev', role: 'developer', password: 'longenough' })).status, 400, 'first must be an admin');
  assert.equal((await as(shared)('/accounts', { username: 'boss', name: 'Boss', role: 'admin', password: 'short' })).status, 400);
  assert.equal((await as(shared)('/accounts', { username: 'Boss', name: 'Boss', role: 'admin', password: 'longenough' })).first, true);

  assert.equal((await as(shared)('/snapshot')).status, 401);
  assert.equal((await admin('/snapshot')).status, 401);
  assert.equal((await call('/admin/login', { username: 'Jay', password: 'shared-pass' })).status, 401);

  const boss = as((await call('/admin/login', { username: 'BOSS', password: 'longenough' })).token);
  await boss('/accounts', { username: 'dev', name: 'Dev', role: 'developer', password: 'devpassword' });
  const dev = as((await call('/admin/login', { username: 'dev', password: 'devpassword' })).token);

  // A developer sees and moves phones, nothing else.
  assert.equal((await dev(`/devices/${p.id}/checkout`, { userId: 'dev-a' })).status, 200);
  assert.equal((await dev(`/devices/${p.id}/return`, {})).status, 200);
  const snap = await dev('/snapshot');
  assert.equal(snap.me.role, 'developer');
  assert.deepEqual([snap.events, snap.alerts], [[], []]);
  assert.equal(snap.devices[0].locate, null);
  for (const [path, body, method] of [['/settings'], ['/accounts', {}], ['/enroll-key', {}], ['/developers', { name: 'X' }], ['/projects', { name: 'X' }],
    [`/devices/${p.id}`, {}, 'DELETE'], [`/devices/${p.id}`, {}, 'PATCH'], [`/devices/${p.id}/locate`, { on: true }], [`/devices/${p.id}/wifi`, { on: false }],
    [`/devices/${p.id}/history`], ['/reports?from=2026-01-01&to=2026-02-01']]) {
    assert.equal((await dev(path, body, method)).status, 403, `${method ?? ''} ${path}`);
  }
  assert.ok((await boss('/snapshot')).events.some((e) => e.actor === 'dashboard: Dev' && e.action === 'checkout'));

  // The only admin can't be lost; turning an account off signs it out.
  const [b, d] = ['boss', 'dev'].map((u) => u);
  const ids = Object.fromEntries((await boss('/settings')).accounts.map((a) => [a.username, a.id]));
  assert.equal((await boss(`/accounts/${ids[b]}`, { role: 'developer' }, 'PATCH')).status, 400);
  await boss(`/accounts/${ids[d]}`, { active: false }, 'PATCH');
  assert.equal((await dev('/snapshot')).status, 401);
  assert.equal((await call('/admin/login', { username: 'dev', password: 'devpassword' })).status, 401);

  // Changing a password needs the current one, and signs out everywhere else.
  const other = as((await call('/admin/login', { username: 'boss', password: 'longenough' })).token);
  assert.equal((await boss('/me/password', { current: 'wrong', password: 'evenlonger' })).status, 400);
  assert.equal((await boss('/me/password', { current: 'longenough', password: 'evenlonger' })).status, 200);
  assert.equal((await other('/snapshot')).status, 401);
  assert.equal((await boss('/snapshot')).status, 200);
  await boss('/logout', {});
  assert.equal((await boss('/snapshot')).status, 401);
  assert.ok(!JSON.stringify(await store.listEvents()).includes('evenlonger'));
});

test('guessing is slowed down', async () => {
  for (let i = 0; i < 10; i++) assert.equal((await call('/admin/login', { username: 'x', password: `no${i}` })).status, 401);
  assert.equal((await call('/admin/login', { username: 'Jay', password: 'shared-pass' })).status, 429);
  for (let i = 0; i < 10; i++) await call('/enroll', { enrollKey: `no${i}`, platform: 'ios' });
  assert.equal((await call('/enroll', { enrollKey: 'first-key', platform: 'ios' })).status, 429);
  let now = 0;
  const l = createLimiter({ max: 1, minutes: 10, clock: () => new Date(now) });
  l.failed('a');
  assert.deepEqual([l.blocked('a'), l.blocked('b')], [true, false]);
  now = 11 * MIN;
  assert.equal(l.blocked('a'), false);
});

test('enrollment key: replaced or turned off; phones already added keep working', async () => {
  const p = await phone();
  const { key } = await admin('/enroll-key', {});
  assert.equal((await call('/enroll', { enrollKey: 'first-key', platform: 'ios' })).status, 403);
  assert.equal((await call('/enroll', { enrollKey: key, platform: 'ios' })).status, 200);
  assert.equal((await admin('/settings')).enrollKey, 'dashboard');
  await admin('/enroll-key', { on: false });
  assert.match((await call('/enroll', { enrollKey: key, platform: 'ios' })).error, /turned off/);
  assert.equal((await p.send('/state')).status, 200);
});

test('an action sent twice counts once, and a late one never undoes a newer check-out', async () => {
  const p = await phone();
  await p.send('/checkout', { userId: 'dev-a', actionId: 'one' });
  await p.send('/return', { actionId: 'two' });
  let s = await p.send('/checkout', { userId: 'dev-a', actionId: 'one' }); // the answer got lost, so it's sent again
  assert.equal(s.holder, null);

  await admin(`/devices/${p.id}/checkout`, { userId: 'dev-b' });
  s = await p.send('/checkout', { userId: 'dev-a', agoMs: 2 * HOUR, actionId: 'three' });
  assert.equal(s.holder.name, 'Ben', 'given to Ben after Asha used it offline');
  s = await p.send('/return', { agoMs: HOUR, actionId: 'four' });
  assert.equal(s.holder.name, 'Ben');
  assert.equal((await store.listEvents()).filter((e) => e.action === 'conflict').length, 2);
  s = await p.send('/return', { actionId: 'five' }); // now, not late
  assert.equal(s.holder, null);
});

test('several check-ins saved on one phone are all kept, in order', async () => {
  const p = await phone();
  await p.send('/checkout', { userId: 'dev-a', agoMs: 5 * HOUR, actionId: '1' });
  await p.send('/checkout', { userId: 'dev-b', agoMs: 4 * HOUR, actionId: '2' });
  const s = await p.send('/return', { agoMs: 3 * HOUR, actionId: '3' });
  assert.equal(s.holder, null);
  assert.equal((await store.listSessions()).length, 2);
});

test('lost: nobody can be given it, until someone checks in on the phone itself', async () => {
  const p = await phone();
  await admin(`/devices/${p.id}/lost`, { on: true });
  assert.equal((await admin('/snapshot')).devices[0].status, 'lost');
  assert.match((await admin(`/devices/${p.id}/checkout`, { userId: 'dev-a' })).error, /lost/);
  await p.send('/checkout', { userId: 'dev-a', agoMs: 5 * HOUR }); // from before it got lost
  assert.equal((await admin('/snapshot')).devices[0].status, 'lost');
  await p.send('/return', {});
  await p.send('/checkout', { userId: 'dev-b' });
  assert.equal((await admin('/snapshot')).devices[0].status, 'checked_out');
});

test('offline phones are shown as offline, written down once, and are back when they report', async () => {
  const p = await phone(), i = await phone('ios', 'hw-2');
  await db.query(`update devices set last_seen = now() - interval '2 hours'`);
  await service.runRules(); await service.runRules();
  const d = Object.fromEntries((await admin('/snapshot')).devices.map((x) => [x.id, x.offline]));
  assert.deepEqual([d[p.id], d[i.id]], [true, false], 'an iPhone only reports now and then');
  assert.equal((await store.listEvents()).filter((e) => e.action === 'offline').length, 1);
  await p.send('/state');
  assert.equal((await admin('/snapshot')).devices.find((x) => x.id === p.id).offline, false);
});

test('what phones say about themselves', async () => {
  const p = await phone();
  await p.send('/heartbeat', {}, { app: '1.1', os: '15', pending: 2, wifi: 'connected', mobile: 'off', protection: 'none' });
  const [d] = (await admin('/snapshot')).devices;
  assert.deepEqual([d.appVersion, d.osVersion, d.pending, d.wifi.state, d.mobile, d.protection], ['1.1', '15', 2, 'connected', 'off', 'none']);
  assert.deepEqual((await admin('/snapshot')).alerts.map((a) => a.kind).sort(), ['protection', 'sync']);
  await p.send('/heartbeat', {}, { app: '1.1', os: '15', pending: 0, wifi: 'connected', protection: 'admin' });
  assert.deepEqual((await admin('/snapshot')).alerts, []);
  for (const bad of ['x', 'null', '[]', '{"app":"<b>","wifi":"yes","pending":-4}', `{"a":"${'x'.repeat(600)}"}`]) {
    const i = parseInfo(bad);
    assert.ok(i === null || (i.app === null && i.wifi === null && i.pending === 0), bad);
  }
  assert.ok(compareVersions('1.10', '1.9') > 0 && compareVersions('1.1', '1.1.0') === 0);
  const old = { id: 1, name: 'x', platform: 'ios', status: 'available', appVersion: '1.0' };
  assert.deepEqual(alertsFor([old, { ...old, id: 2, appVersion: '1.1' }], { remindAfterHours: 48 }).map((a) => [a.deviceId, a.kind]), [[1, 'version']]);
});

test('Wi-Fi switch: only says "done" when the phone did it', async () => {
  const p = await phone();
  const wifi = async () => (await admin('/snapshot')).devices[0].wifi;
  assert.match((await admin(`/devices/${p.id}/wifi`, { on: false })).error, /Update/);
  await p.send('/commands?wifi=');
  await admin(`/devices/${p.id}/wifi`, { on: false });
  assert.equal((await wifi()).request.status, 'waiting');
  const { wifi: want } = await p.send('/commands?wifi=');
  assert.equal(want.on, false);
  await p.send('/wifi', { id: want.id, status: 'accepted' });
  assert.equal((await wifi()).request.status, 'accepted');
  assert.equal((await p.send('/commands?wifi=')).wifi, null, 'heard: not asked again');
  await p.send('/wifi', { id: want.id, status: 'done' });
  await p.send('/wifi', { id: want.id, status: 'failed' }); // too late
  assert.equal((await wifi()).request.status, 'done');
  await admin(`/devices/${p.id}/wifi`, { on: true });
  await admin(`/devices/${p.id}/wifi`, { on: null });
  assert.equal((await p.send('/commands?wifi=')).wifi, null);
  const i = await phone('ios', 'hw-2');
  assert.match((await admin(`/devices/${i.id}/wifi`, { on: true })).error, /only.*Android/);
});

test('a listening phone hears about the Wi-Fi switch, and that it was removed, at once', async () => {
  const p = await phone();
  const listen = () => p.send('/commands?ring=&wifiOff=0&locate=&wifi=&wait=20');
  const t = Date.now();
  let news = listen();
  await new Promise((r) => setTimeout(r, 150));
  await admin(`/devices/${p.id}/wifi`, { on: false });
  assert.equal((await news).wifi.on, false);
  await admin(`/devices/${p.id}/wifi`, { on: null });
  news = listen();
  await new Promise((r) => setTimeout(r, 150));
  await admin(`/devices/${p.id}`, undefined, 'DELETE');
  assert.equal((await news).status, 401);
  assert.ok(Date.now() - t < 5000);
});

test('history and reports', async () => {
  const p = await phone(), idle = await phone('ios', 'hw-2');
  await db.query(`update devices set created_at = now() - interval '60 days'`);
  await p.send('/checkout', { userId: 'dev-a', projectName: 'Alpha', agoMs: 10 * HOUR });
  await p.send('/checkout', { userId: 'dev-b', agoMs: 4 * HOUR });
  await p.send('/return', { agoMs: 2 * HOUR });
  const now = Date.now();
  const q = `from=${new Date(now - 20 * HOUR).toISOString()}&to=${new Date(now).toISOString()}`;
  const r = await admin(`/reports?${q}`);
  assert.equal(r.checkouts, 2);
  assert.equal(r.averageHours, 4);
  assert.deepEqual(r.byDeveloper.map((x) => [x.name, x.hours]), [['Asha', 6], ['Ben', 2]]);
  assert.deepEqual(r.byProject.map((x) => [x.name, x.hours]), [['Alpha', 6], ['No project', 2]]);
  assert.deepEqual(r.byDevice.map((x) => [x.id, x.used, x.idle30]), [[p.id, 40, false], [idle.id, 0, true]]);
  // Only the part inside the period counts.
  const half = await admin(`/reports?from=${new Date(now - 7 * HOUR).toISOString()}&to=${new Date(now).toISOString()}`);
  assert.equal(half.byDeveloper[0].hours, 3);
  const h = await admin(`/devices/${p.id}/history`);
  assert.deepEqual(h.sessions.map((s) => [s.user_name, s.project_name]), [['Ben', null], ['Asha', 'Alpha']]);
  assert.equal((await admin(`/sessions?${q}`)).sessions.length, 2);
  assert.equal((await admin('/reports?from=x&to=y')).status, 400);
});

test('chat: only listed admins may remove a phone', async () => {
  const { handleCommand } = await import('../src/bot.js');
  const p = await phone();
  const ctx = (adminUsers) => ({ store, service, offices: [], rules: config.rules, adminUsers, resolveUser: async () => ({ name: 'Jay' }) });
  assert.match((await handleCommand(`remove #${p.id}`, 'u1', ctx([]))).text, /Only DeviceTrack admins/);
  assert.ok(await store.getDevice(p.id));
  await handleCommand(`remove #${p.id}`, 'u1', ctx(['u1']));
  assert.equal(await store.getDevice(p.id), null);
  assert.ok((await store.listEvents()).some((e) => e.actor === 'chat: Jay'));
});

test('keep Wi-Fi on after a return: switching it on also brings back Wi-Fi that is off', async () => {
  const p = await phone();
  await p.send('/commands?wifi=', undefined, { app: '1.3', wifi: 'off' });
  const set = (wifiOff) => admin(`/devices/${p.id}`, { wifiOff }, 'PATCH');
  await set(true);
  assert.equal((await p.send('/commands?wifi=')).wifi, null);
  await set(false);
  const c = await p.send('/commands?wifi=');
  assert.deepEqual([c.wifi.on, c.wifiOffAfterReturn], [true, false]);
  await set(true); // changed their mind before the phone heard it
  assert.equal((await p.send('/commands?wifi=')).wifi, null);
});

test('project names: up to 30 characters, and a long one never stops a check-in', async () => {
  const p = await phone();
  const add = (name) => admin('/projects', { name });
  assert.match((await add('x'.repeat(31))).error, /up to 30 characters/);
  assert.equal((await add('y'.repeat(30))).project.name.length, 30);
  // An older app still sends longer ones: cut by whole characters, also with an emoji on the edge.
  let s = await p.send('/checkout', { userId: 'dev-a', projectName: `${'z'.repeat(29)}\u{1F600}\u{1F600} more` });
  assert.equal(s.holder.project.name, `${'z'.repeat(29)}\u{1F600}`);
  // One made before the limit is still found by its full name.
  const old = await createStore(db).addProject('An older project with a really long name');
  s = await p.send('/checkout', { userId: 'dev-a', projectName: old.name });
  assert.equal(s.holder.project.id, String(old.id));
});
