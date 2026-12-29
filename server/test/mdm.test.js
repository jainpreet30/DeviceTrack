// Our MDM, end to end over HTTP: the real server code, a stand-in for NanoMDM, and a simulated iPhone
// that only acts on commands while it is online.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { createAdminRouter } from '../src/admin.js';
import { createApiRouter } from '../src/api.js';
import { createMdm, createMdmWebhook } from '../src/mdm.js';
import { createIdentity } from '../src/identity.js';
import { identify, readCertificate, readKey } from '../scripts/mdm-cert.js';

const KEY = 'webhook-key', API = 'api-key', BUNDLE = 'com.acme.devicetrack', UDID = '00008110-000A1B2C3D4E5F60';
const config = { offices: [], rules: { autoReturnHours: 2, missingDays: 3 }, dashboardPassword: 'pw', enrollKey: 'ek', chat: 'none' };
const listen = (app) => new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
const at = (s) => `http://127.0.0.1:${s.address().port}`;

let db, store, service, mdm, nano, web, base, now, device, token, phone;

// ---------- NanoMDM stand-in ----------
const bad = []; // anything the real one would refuse
function nanoApp() {
  const app = express();
  app.use(express.text({ type: () => true, limit: '1mb' }));
  app.use((req, res, next) => {
    if (phone.nanoDown) return res.status(500).send('down');
    if (req.get('authorization') !== `Basic ${Buffer.from(`nanomdm:${API}`).toString('base64')}`) { bad.push('auth'); return res.sendStatus(401); }
    next();
  });
  app.put('/v1/enqueue/:id', async (req, res) => {
    const uuid = /<key>CommandUUID<\/key><string>([^<]+)/.exec(req.body)?.[1];
    const type = /<key>RequestType<\/key><string>([^<]+)/.exec(req.body)?.[1];
    if (req.params.id !== UDID || !uuid || !type) bad.push(req.body);
    phone.queue.push({ uuid, type, body: req.body });
    res.json({ status: { [req.params.id]: { push_result: 'x' } }, command_uuid: uuid, request_type: type });
  });
  app.get('/v1/push/:id', (req, res) => { phone.pushes++; res.json({}); });
  app.get('/v1/pushcert', (req, res) => res.json({ topic: req.query.topic, not_after: '2027-12-01T00:00:00Z' }));
  return app;
}

// ---------- the iPhone ----------
async function hook(topic, ev, key = KEY) {
  const body = JSON.stringify({ topic, created_at: now.toISOString(), event_id: 'e', ...ev });
  const res = await fetch(`${base}/mdm-webhook`, { method: 'POST', body, headers: { 'Content-Type': 'application/json',
    'X-Hmac-Signature': crypto.createHmac('sha256', key).update(body).digest('base64') } });
  return res.status;
}
const ids = { udid: UDID, enrollment_id: UDID, ids: { id: UDID, type: 'Device' } };
/** Comes online: does everything that's queued, in order, and answers. */
async function online() {
  while (phone.queue.length) {
    const { uuid, type, body } = phone.queue.shift();
    let status = 'Acknowledged', extra = '';
    if (type === 'InstallProfile') {
      const profile = Buffer.from(/<key>Payload<\/key><data>([^<]+)/.exec(body)[1], 'base64').toString();
      if (!phone.supervised) { status = 'Error'; extra = '<key>ErrorChain</key><array><dict><key>USEnglishDescription</key><string>Must be supervised</string></dict></array>'; }
      else if (profile.includes('com.apple.app.lock')) { assert.ok(profile.includes(BUNDLE)); phone.appLock = true; }
      else if (profile.includes('autonomousSingleAppModePermittedAppIDs')) { assert.ok(profile.includes(BUNDLE)); phone.mayLock = true; }
    } else if (type === 'RemoveProfile') {
      if (phone.appLock) phone.appLock = false; else status = 'Error';
    } else if (type === 'DeviceInformation') extra = `<key>QueryResponses</key><dict><key>IsSupervised</key><${phone.supervised}/></dict>`;
    assert.equal(await hook('mdm.Connect', { acknowledge_event: { ...ids, status, command_uuid: uuid, raw_payload: Buffer.from(`<plist><dict>${extra}</dict></plist>`).toString('base64') } }), 200);
  }
}
const idle = () => new Promise((r) => setTimeout(r, 60)); // the service doesn't wait for the MDM
const params = () => { const u = new URL(/<key>ServerURL<\/key><string>([^<]+)/.exec(phone.profile)[1].replace(/&amp;/g, '&')); return Object.fromEntries(u.searchParams); };
async function join() {
  phone.profile = await mdm.profileFor(await store.getDevice(device.id));
  await hook('mdm.Authenticate', { checkin_event: { ...ids, url_params: params(), raw_payload: '' } });
  await hook('mdm.TokenUpdate', { checkin_event: { ...ids, url_params: params(), raw_payload: '', token_update_tally: 1 } });
  await online();
}
async function app(p, body) {
  const res = await fetch(`${base}/api${p}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json(); assert.equal(res.status, 200, JSON.stringify(json)); await idle(); return json;
}
async function dash(p, method = 'POST', body) {
  const res = await fetch(`${base}/api/admin${p}`, { method, headers: { 'X-Dashboard-Key': 'pw', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  const json = await res.json(); await idle(); return { status: res.status, json };
}
const view = async () => (await dash('/snapshot', 'GET')).json.devices[0].mdm;

before(async () => {
  db = await createDb('pglite:memory');
  store = createStore(db);
  phone = {};
  nano = await listen(nanoApp());
  mdm = createMdm({ store, clock: () => now, identity: async () => ({ p12: Buffer.from('p12'), password: 'x' }),
    config: { url: at(nano), apiKey: API, webhookKey: KEY, bundleId: BUNDLE, topic: 'com.apple.mgmt.External.1', publicUrl: 'https://dt.example.com', caCert: 'c', caKey: 'k' } });
  service = createService({ store, mdm, offices: [], rules: config.rules, clock: () => now });
  const a = express();
  a.use('/mdm-webhook', createMdmWebhook(mdm));
  a.use('/api/admin', createAdminRouter({ store, service, config }));
  a.use('/api', createApiRouter({ store, service, config }));
  web = await listen(a); base = at(web);
  await store.seedManualUsers([{ id: 'dev-a', name: 'Asha' }]);
});
after(async () => { nano.close(); web.close(); await db.close(); });
beforeEach(async () => {
  await db.query('delete from devices');
  now = new Date();
  phone = { queue: [], pushes: 0, supervised: true, appLock: false, mayLock: false, nanoDown: false };
  ({ device, token } = await store.enrollDevice({ name: 'iPhone 13', platform: 'ios', model: 'iPhone', hardwareId: 'h' }));
});

test('mdm: joining gives the app permission to lock itself, and only then', async () => {
  assert.equal((await app('/state')).lockWhenFree, false);
  await join();
  assert.ok(phone.mayLock);
  assert.equal((await app('/state')).lockWhenFree, true);
  const v = await view();
  assert.deepEqual([v.managed, v.ready, v.supervised, v.locked, v.error], [true, true, true, false, null]);
  assert.match(phone.profile, /<key>AccessRights<\/key><integer>19<\/integer>/); // can't erase
});

test('mdm: returned on the phone, it locks itself; if it cannot, the server does', async () => {
  await join();
  await app('/checkout', { userId: 'dev-a' });
  await app('/return', {});
  assert.equal(phone.queue.filter((q) => q.type === 'InstallProfile').length, 0);
  await app('/lock-state', { locked: true });
  assert.equal((await view()).locked, true);
  await app('/lock-state', { locked: false });
  await online();
  assert.ok(phone.appLock);
  await app('/checkout', { userId: 'dev-a' });
  await online();
  assert.equal(phone.appLock, false);
  assert.equal((await view()).locked, false);
});

test('mdm: 2 hours without use locks it from the server, and check-in unlocks it', async () => {
  await join();
  await app('/checkout', { userId: 'dev-a' });
  await app('/heartbeat', { inUse: true });
  now = new Date(now.getTime() + 3 * 3600 * 1000);
  await service.runRules(); await idle(); await online();
  assert.ok(phone.appLock);
  assert.equal((await view()).locked, true);
  await app('/checkout', { userId: 'dev-a' }); await online();
  assert.equal(phone.appLock, false);
});

test('mdm: lock and check-in while it was offline end unlocked', async () => {
  await join();
  await app('/checkout', { userId: 'dev-a' });
  await dash(`/devices/${device.id}/return`);
  await app('/checkout', { userId: 'dev-a' }); // both still queued
  assert.deepEqual(phone.queue.map((q) => q.type), ['InstallProfile', 'RemoveProfile']);
  await online();
  const v = await view();
  assert.deepEqual([phone.appLock, v.locked, v.waiting], [false, false, false]);
});

test('mdm: when NanoMDM is down, the unlock is sent later and check-in still works', async () => {
  await join();
  await dash(`/devices/${device.id}/lock`); await online();
  assert.ok(phone.appLock);
  phone.nanoDown = true;
  assert.equal((await app('/checkout', { userId: 'dev-a' })).holder.name, 'Asha');
  assert.match((await view()).error, /reach the MDM server/);
  phone.nanoDown = false;
  await mdm.reconcile(); await online();
  assert.equal(phone.appLock, false);
  assert.equal((await view()).error, null);
});

test('mdm: a phone that does not answer is nudged', async () => {
  await join();
  await dash(`/devices/${device.id}/lock`);
  now = new Date(now.getTime() + 10 * 60 * 1000);
  await mdm.reconcile();
  assert.equal(phone.pushes, 1);
  assert.equal(mdm.status().certExpires, '2027-12-01T00:00:00Z');
});

test('mdm: Unlock on the dashboard holds until the next check-in; maintenance and removal unlock too', async () => {
  await join();
  await dash(`/devices/${device.id}/lock`); await online();
  await dash(`/devices/${device.id}/unlock`); await online();
  assert.equal(phone.appLock, false);
  assert.equal((await app('/state')).lockWhenFree, false); // the app lets go as well
  await app('/checkout', { userId: 'dev-a' });
  assert.equal((await app('/return', {})).lockWhenFree, true);

  await dash(`/devices/${device.id}/lock`); await online();
  await dash(`/devices/${device.id}`, 'PATCH', { maintenance: true }); await online();
  assert.equal(phone.appLock, false);
  await dash(`/devices/${device.id}`, 'PATCH', { maintenance: false }); await online();
  assert.ok(phone.appLock);
  await dash(`/devices/${device.id}`, 'DELETE');
  assert.equal(phone.queue.at(-1).type, 'RemoveProfile');
});

test('mdm: someone holding it cannot be locked out from the dashboard', async () => {
  await join();
  await app('/checkout', { userId: 'dev-a' });
  assert.equal((await dash(`/devices/${device.id}/lock`)).status, 400);
  assert.equal(phone.queue.filter((q) => q.type === 'InstallProfile').length, 0);
});

test('mdm: not supervised is explained, and never leaves it half locked', async () => {
  phone.supervised = false;
  await join();
  const v = await view();
  assert.equal(v.supervised, false);
  assert.match(v.error, /Must be supervised/);
  assert.equal((await app('/state')).lockWhenFree, false);
  await dash(`/devices/${device.id}/lock`); await online();
  await mdm.reconcile();
  assert.equal(phone.queue.length, 0); // doesn't keep asking
});

test('mdm: forged messages and stolen addresses are refused', async () => {
  assert.equal(await hook('mdm.Authenticate', { checkin_event: { ...ids, raw_payload: '' } }, 'wrong'), 403);
  await hook('mdm.Authenticate', { checkin_event: { ...ids, url_params: { d: String(device.id), k: 'nope' }, raw_payload: '' } });
  assert.equal((await store.getDevice(device.id)).mdm_id, null);
  const res = await fetch(`${base}/api/admin/devices/${device.id}/mdm-profile`);
  assert.equal(res.status, 401);
});

test('mdm: removing management on the device is noticed', async () => {
  await join();
  await hook('mdm.CheckOut', { checkin_event: { ...ids, raw_payload: '' } });
  assert.equal((await view()).managed, false);
  assert.equal((await app('/state')).lockWhenFree, false);
});

test('mdm: nothing was sent that NanoMDM would refuse', () => assert.deepEqual(bad, []));

let hasOpenssl = true;
try { execFileSync('openssl', ['version']); } catch { hasOpenssl = false; }

test('mdm: device certificates are real and signed by our CA; Apple certificates are told apart', { skip: !hasOpenssl }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-test-'));
  const f = (n) => path.join(dir, n);
  const make = (name, dn) => {
    fs.writeFileSync(f('c.cnf'), `[req]\nprompt=no\ndistinguished_name=dn\n[dn]\n${dn}\n`);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '30', '-config', f('c.cnf'), '-keyout', f(`${name}.key`), '-out', f(`${name}.pem`)], { stdio: 'ignore' });
  };
  try {
    make('ca', 'CN=Test CA');
    const { p12, password } = await createIdentity({ caCert: f('ca.pem'), caKey: f('ca.key'), name: 'DeviceTrack device 1' });
    fs.writeFileSync(f('id.p12'), p12);
    const pem = execFileSync('openssl', ['pkcs12', '-in', f('id.p12'), '-nodes', '-passin', `pass:${password}`], { stdio: ['ignore', 'pipe', 'ignore'] }).toString();
    const cert = new crypto.X509Certificate(/-----BEGIN CERT[\s\S]+?-----END CERTIFICATE-----/.exec(pem)[0]);
    assert.ok(cert.verify(new crypto.X509Certificate(fs.readFileSync(f('ca.pem'))).publicKey));
    assert.ok(cert.checkPrivateKey(crypto.createPrivateKey(pem)));

    make('push', 'UID=com.apple.mgmt.External.abc-1\nCN=APSP:abc-1');
    make('dev', 'CN=Apple Development: Jo (ABC)');
    make('vendor', 'CN=MDM Vendor: Acme');
    const kind = (n) => identify(readCertificate(f(`${n}.pem`)));
    assert.equal(kind('push').topic, 'com.apple.mgmt.External.abc-1');
    assert.deepEqual(['push', 'dev', 'vendor'].map((n) => kind(n).kind), ['push', 'signing', 'vendor']);
    readKey(f('push.key'), readCertificate(f('push.pem')));
    assert.throws(() => readKey(f('dev.key'), readCertificate(f('push.pem'))), /doesn't belong/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
