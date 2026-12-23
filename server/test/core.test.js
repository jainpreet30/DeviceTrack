import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { ipMatches, officeForIp } from '../src/offices.js';
import { parseOffices } from '../src/config.js';
import { handleCommand, handleAction } from '../src/bot.js';
import { buildHome } from '../src/slack.js';

const offices = parseOffices(JSON.stringify([
  { id: 'A', name: 'Office A', ips: ['203.0.113.10', '2001:db8:a::/48'] },
  { id: 'B', name: 'Office B', ips: ['198.51.100.0/24'] },
]));
const IP_A = '203.0.113.10';
const IP_B = '198.51.100.77';
const IP_MOBILE = '100.64.1.1';

let store, service, sent, now, ctx;

function makeNotifier() {
  return {
    log: async (text) => sent.push({ kind: 'log', text }),
    dm: async (to, text, buttons) => sent.push({ kind: 'dm', to, text, buttons }),
    push: async (device, msg) => { sent.push({ kind: 'push', device: device.id, ...msg }); return true; },
  };
}

beforeEach(async () => {
  const db = await createDb('pglite:memory');
  store = createStore(db);
  sent = [];
  now = new Date('2026-12-21T09:00:00Z');
  const notifier = makeNotifier();
  service = createService({ store, notifier, offices, clock: () => now, rules: { autoReturnHours: 3, remindAfterHours: 48, missingDays: 3, pushCooldownMinutes: 60 } });
  await store.replaceUsers([{ id: 'U1', name: 'Rahul' }, { id: 'U2', name: 'Priya' }, { id: 'U3', name: 'Amit' }]);
  ctx = {
    store, service, offices, rules: { missingDays: 3 }, adminUsers: [],
    resolveUser: async (id) => store.getUser(id),
    syncUsers: async () => 3,
    dm: notifier.dm,
  };
});

const flush = () => new Promise((r) => setImmediate(r));
const hours = (h) => h * 3600 * 1000;

async function enroll(name, platform = 'android', hardwareId) {
  const { device, token } = await store.enrollDevice({ name, platform, model: name, manufacturer: 'X', osVersion: '14', hardwareId }, now);
  return { device, token };
}

test('office detection by public IP (v4, CIDR, v6, mapped)', () => {
  assert.equal(officeForIp(IP_A, offices).id, 'A');
  assert.equal(officeForIp('::ffff:203.0.113.10', offices).id, 'A');
  assert.equal(officeForIp(IP_B, offices).id, 'B');
  assert.equal(officeForIp('2001:db8:a:5::1234', offices).id, 'A');
  assert.equal(officeForIp('2001:db8:b::1', offices), null);
  assert.equal(officeForIp(IP_MOBILE, offices), null);
  assert.equal(ipMatches('10.0.0.5', '10.0.0.0/8'), true);
  assert.equal(ipMatches('garbage', '10.0.0.0/8'), false);
});

test('re-enrolling the same phone keeps its record and invalidates the old token', async () => {
  const first = await enroll('Pixel 7', 'android', 'hw-1');
  const second = await enroll('Pixel 7', 'android', 'hw-1');
  assert.equal(second.device.id, first.device.id);
  assert.equal(await store.deviceByToken(first.token), null);
  assert.equal((await store.deviceByToken(second.token)).id, first.device.id);
  assert.equal((await store.listDevices()).length, 1);
});

test('report tracks office, moves between offices, and away from offices', async () => {
  const { device } = await enroll('Pixel 7');
  let d = await service.report(device, IP_A, { battery: 80, charging: false });
  assert.equal(d.office, 'A');
  assert.equal(d.battery, 80);
  d = await service.report(d, IP_B);
  assert.equal(d.office, 'B');
  assert.equal(d.battery, 80, 'battery kept when not reported');
  await flush();
  assert.ok(sent.some((m) => m.kind === 'log' && m.text.includes('moved from Office A to Office B')));
  d = await service.report(d, IP_MOBILE);
  assert.equal(d.office, null);
  assert.equal(d.last_office, 'B');
});

test('checkout, transfer and return', async () => {
  const { device } = await enroll('Pixel 7');
  await service.report(device, IP_A);
  let res = await service.checkout(device.id, 'U1', 'app');
  assert.equal(res.device.holder_name, 'Rahul');
  assert.equal(res.device.office, 'A');
  res = await service.checkout(device.id, 'U1', 'app');
  assert.equal(res.already, true);

  res = await service.checkout(device.id, 'U2', 'slack');
  assert.equal(res.device.holder_name, 'Priya');
  assert.deepEqual(res.previous, { id: 'U1', name: 'Rahul', handle: null });
  await flush();
  assert.ok(sent.some((m) => m.kind === 'dm' && m.to === 'U1' && m.text.includes('Priya')));

  const back = await service.giveBack(device.id, { reason: 'returned', via: 'app' });
  assert.equal(back.device.holder_id, null);
  assert.equal((await service.state(device.id)).holder, null);
  await assert.rejects(service.checkout(device.id, 'NOPE', 'app'), /Unknown developer/);
});

test('state returns holder, office and the developer list', async () => {
  const { device } = await enroll('iPhone 13', 'ios');
  await service.report(device, IP_B);
  await service.checkout(device.id, 'U3', 'app');
  const s = await service.state(device.id);
  assert.equal(s.holder.name, 'Amit');
  assert.deepEqual(s.office, { id: 'B', name: 'Office B' });
  assert.deepEqual(s.users.map((u) => u.name), ['Amit', 'Priya', 'Rahul']);
});

test('rule: auto-return a charging, unused android phone in an office', async () => {
  const { device } = await enroll('Pixel 7');
  await service.report(device, IP_A, { charging: true, unlock: true });
  await service.checkout(device.id, 'U1', 'app');

  now = new Date(now.getTime() + hours(2));
  await service.report(device, IP_A, { charging: true });
  assert.deepEqual((await service.runRules()).autoReturned, []);

  now = new Date(now.getTime() + hours(1.5));
  await service.report(device, IP_A, { charging: true });
  assert.deepEqual((await service.runRules()).autoReturned, [device.id]);
  await flush();
  assert.ok(sent.some((m) => m.kind === 'dm' && m.to === 'U1' && m.text.includes('marked as returned')));
});

test('rule: no auto-return when unlocked recently, not charging, or away', async () => {
  const { device: a } = await enroll('Unlocked');
  const { device: b } = await enroll('Not charging');
  const { device: c } = await enroll('Away');
  for (const d of [a, b, c]) await service.checkout(d.id, 'U1', 'app');
  now = new Date(now.getTime() + hours(4));
  await service.report(a, IP_A, { charging: true, unlock: true });
  await service.report(b, IP_A, { charging: false });
  await service.report(c, IP_MOBILE, { charging: true });
  assert.deepEqual((await service.runRules()).autoReturned, []);
});

test('rule: long-hold reminder once a day, and missing devices once', async () => {
  const { device } = await enroll('Galaxy S23');
  await service.checkout(device.id, 'U2', 'slack');
  now = new Date(now.getTime() + hours(49));
  await service.report(device, IP_A); // keep it "seen"
  let done = await service.runRules();
  assert.deepEqual(done.reminded, [device.id]);
  assert.deepEqual((await service.runRules()).reminded, [], 'not twice in a day');
  now = new Date(now.getTime() + hours(25));
  await service.report(device, IP_A);
  assert.deepEqual((await service.runRules()).reminded, [device.id]);

  now = new Date(now.getTime() + hours(24 * 4));
  done = await service.runRules();
  assert.deepEqual(done.missing, [device.id]);
  assert.deepEqual((await service.runRules()).missing, []);
  await service.report(device, IP_A);
  assert.equal((await store.getDevice(device.id)).missing_notified, false, 'reset when it reports again');
});

test('iOS push when an automation reports use with nobody checked in, with cooldown', async () => {
  const { device } = await enroll('iPhone 15', 'ios');
  await store.setPushToken(device.id, 'ab'.repeat(32), 'production');
  const d = await store.getDevice(device.id);
  await service.report(d, IP_A, { trigger: 'automation' });
  await service.report(d, IP_A, { trigger: 'automation' });
  await flush();
  assert.equal(sent.filter((m) => m.kind === 'push').length, 1);

  now = new Date(now.getTime() + hours(2));
  await service.checkout(device.id, 'U1', 'app');
  await service.report(d, IP_A, { trigger: 'automation' });
  await flush();
  assert.equal(sent.filter((m) => m.kind === 'push').length, 1, 'no push when someone has it');
});

test('bot commands (Slack formatting): list, where, take, mine, return, request, rename', async () => {
  const { device: p7 } = await enroll('Pixel 7');
  const { device: p7p } = await enroll('Pixel 7 Pro');
  const { device: ip } = await enroll('iPhone 13', 'ios');
  await service.report(p7, IP_A);
  await service.report(ip, IP_B);

  let r = await handleCommand('', 'U1', ctx);
  assert.match(r.text, /3 device\(s\)\* · 3 free/);
  r = await handleCommand('list ios', 'U1', ctx);
  assert.match(r.text, /iPhone 13/);
  assert.doesNotMatch(r.text, /Pixel/);
  r = await handleCommand('list B', 'U1', ctx);
  assert.match(r.text, /iPhone 13/);

  r = await handleCommand('take pixel', 'U1', ctx);
  assert.match(r.text, /matches 2 devices/);
  r = await handleCommand('take pixel 7', 'U1', ctx); // exact name wins
  assert.match(r.text, /now under your name/);
  assert.equal((await store.getDevice(p7.id)).holder_id, 'U1');

  r = await handleCommand('pixel 7', 'U2', ctx);
  assert.match(r.text, /<@U1>/);
  assert.match(r.text, /Office A/);

  r = await handleCommand('request #' + p7.id, 'U2', ctx);
  assert.match(r.text, /Asked <@U1>/);
  const ask = sent.find((m) => m.kind === 'dm' && m.to === 'U1' && m.buttons);
  assert.ok(ask);
  const handover = ask.buttons[0];
  r = await handleAction(handover.action, handover.value, 'U1', ctx);
  assert.match(r.text, /handed over to <@U2>/);
  assert.equal((await store.getDevice(p7.id)).holder_id, 'U2');

  r = await handleCommand('mine', 'U2', ctx);
  assert.match(r.text, /Pixel 7/);
  r = await handleCommand('return', 'U2', ctx);
  assert.match(r.text, /marked as returned/);
  r = await handleCommand('return', 'U2', ctx);
  assert.match(r.text, /don't have any/);

  r = await handleCommand(`rename #${p7p.id} Pixel 7 Pro (QA)`, 'U3', ctx);
  assert.match(r.text, /renamed/);
  assert.equal((await store.getDevice(p7p.id)).name, 'Pixel 7 Pro (QA)');

  r = await handleCommand('nokia', 'U3', ctx);
  assert.match(r.text, /No device matches/);
});

test('app home shows the right button per device', async () => {
  const { device: a } = await enroll('A phone');
  const { device: b } = await enroll('B phone');
  const { device: c } = await enroll('C phone');
  await service.checkout(b.id, 'U1', 'app');
  await service.checkout(c.id, 'U2', 'app');
  const view = buildHome(await store.listDevices(), 'U1', { offices });
  const buttons = view.blocks.filter((x) => x.accessory).map((x) => x.accessory.action_id);
  assert.deepEqual(buttons, ['dt_take', 'dt_return', 'dt_request']);
  assert.ok(a);
});

test('office picked at check-out: shown while held, remembered per developer, can be changed', async () => {
  const { device } = await enroll('Pixel 7');
  await service.report(device, IP_MOBILE);
  const officeOf = async (id) => (await service.state(device.id)).users.find((u) => u.id === id).office;
  assert.equal(await officeOf('U1'), null); // never checked in: nothing to preselect

  await service.checkout(device.id, 'U1', 'app', { office: 'A' });
  await service.report(await store.getDevice(device.id), IP_MOBILE); // a later heartbeat keeps it
  assert.equal((await store.getDevice(device.id)).office, 'A');
  assert.equal(await officeOf('U1'), 'A');
  assert.equal(await officeOf('U2'), null);

  await service.checkout(device.id, 'U2', 'app', { office: 'B' });
  assert.equal((await store.getDevice(device.id)).office, 'B');
  await service.checkout(device.id, 'U1', 'app', { office: 'B' }); // changed their mind
  assert.equal(await officeOf('U1'), 'B');

  // Without a pick (dashboard, chat) the remembered office stays.
  await service.giveBack(device.id, { reason: 'returned', via: 'app' });
  await service.checkout(device.id, 'U1', 'chat');
  assert.equal(await officeOf('U1'), 'B');
  await assert.rejects(service.checkout(device.id, 'U2', 'app', { office: 'nope' }), /Unknown office/);
  assert.equal((await store.getDevice(device.id)).holder_id, 'U1');
});

test('office Wi-Fi beats the picked office, and a picked office alone never auto-returns', async () => {
  const { device } = await enroll('Pixel 8');
  await service.report(device, IP_A);
  await service.checkout(device.id, 'U1', 'app', { office: 'B' });
  assert.equal((await store.getDevice(device.id)).office, 'A');

  const home = (await enroll('Pixel 9')).device;
  await service.report(home, IP_MOBILE, { charging: true });
  await service.checkout(home.id, 'U2', 'app', { office: 'A' });
  now = new Date(now.getTime() + hours(5));
  await service.report(await store.getDevice(home.id), IP_MOBILE, { charging: true });
  assert.deepEqual((await service.runRules()).autoReturned, []);
});

test('actions sent late by an offline phone keep their real time and order', async () => {
  const { device } = await enroll('Pixel 7');
  const t0 = now;
  now = new Date(t0.getTime() + hours(5));
  await service.checkout(device.id, 'U1', 'app', { office: 'A', agoMs: hours(4) });
  assert.equal(new Date((await store.getDevice(device.id)).held_since).getTime(), t0.getTime() + hours(1));
  await service.checkout(device.id, 'U1', 'app', { office: 'A', agoMs: hours(4) }); // sent twice: no harm
  await service.giveBack(device.id, { reason: 'returned', via: 'app', office: 'B', agoMs: hours(2) });
  await service.giveBack(device.id, { reason: 'returned', via: 'app', office: 'B', agoMs: hours(2) });
  await service.checkout(device.id, 'U2', 'app', { agoMs: hours(3) }); // wrong clock: not before the return
  const d = await store.getDevice(device.id);
  assert.equal(d.holder_id, 'U2');
  assert.equal(new Date(d.held_since).getTime(), t0.getTime() + hours(3));
  await flush();
  const events = (await store.listEvents()).filter((e) => e.device_id === device.id);
  assert.deepEqual(events.map((e) => e.action), ['checkout', 'return', 'checkout']);
  assert.match(events[1].detail, /Office B · saved offline/);
});

test('a phone nobody used returns itself, unless someone else has it by then', async () => {
  const { device } = await enroll('Pixel 9');
  await service.checkout(device.id, 'U1', 'app');
  assert.equal((await service.state(device.id)).autoReturnHours, 3); // the phone counts, using this
  now = new Date(now.getTime() + hours(3));
  const idle = (expect, agoMs = 0) => service.giveBack(device.id, { reason: 'idle', via: 'rule', expect, agoMs });

  await idle({ id: 'U2', name: '' }); // the phone's picture was out of date
  assert.equal((await service.state(device.id)).holder.id, 'U1');
  await idle({ id: 'U1', name: '' });
  assert.equal((await service.state(device.id)).holder, null);
  await flush();
  assert.ok(sent.some((m) => m.kind === 'dm' && m.to === 'U1' && m.text.includes('not used for 3h')));

  // Taken again (from the dashboard) before the phone could send its return: that check-out stays.
  await service.checkout(device.id, 'U1', 'app');
  now = new Date(now.getTime() + hours(1));
  await idle({ id: 'U1', name: '' }, hours(2));
  assert.equal((await service.state(device.id)).holder.id, 'U1');
});

test('state says who returned the phone last, to preselect at the next check-in', async () => {
  const { device } = await enroll('Pixel 10');
  const last = async () => (await service.state(device.id)).lastHolderId;
  assert.equal(await last(), null);
  for (const u of ['U1', 'U2']) {
    await service.checkout(device.id, u, 'app');
    now = new Date(now.getTime() + hours(1));
  }
  await service.giveBack(device.id, { reason: 'returned', via: 'app' });
  assert.equal(await last(), 'U2');
});

test('rule: an iPhone or iPad with no sign of use is returned, others are left alone', async () => {
  const { device: used } = await enroll('iPad Air', 'ios');
  const { device: idle } = await enroll('iPhone 15', 'ios');
  const { device: oldApp } = await enroll('iPhone 12', 'ios'); // never reports use
  for (const d of [used, idle]) await service.report(d, IP_MOBILE, { unlock: true });
  for (const d of [used, idle, oldApp]) await service.checkout(d.id, 'U1', 'app');
  now = new Date(now.getTime() + hours(2));
  await service.report(used, IP_MOBILE, { unlock: true }); // "Still using it"
  await service.report(idle, IP_MOBILE); // a background refresh isn't use
  now = new Date(now.getTime() + hours(1.5));
  assert.deepEqual((await service.runRules()).autoReturned, [idle.id]);
  assert.equal((await service.state(used.id)).holder.id, 'U1');
});
