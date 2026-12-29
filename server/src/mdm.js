// Our own MDM for iPhones and iPads. NanoMDM (a separate container) speaks Apple's protocol;
// this decides what to send, and follows what came back through its webhook.
//
// Two locks, both "only DeviceTrack can be used":
//   * the app locks itself on return and unlocks at check-in. It works offline, but needs the app to be open,
//     and permission from the "setup" profile sent here once.
//   * the server locks from afar (an App Lock profile) when the phone wasn't returned on the phone itself:
//     after 2 hours without use, or from the dashboard. The phone needs internet to unlock again.
import crypto from 'node:crypto';
import express from 'express';
import { UserError } from './service.js';

const PREFIX = 'com.devicetrack';
export const LOCK_PROFILE = `${PREFIX}.lock`;
export const SETUP_PROFILE = `${PREFIX}.setup`;
const RETRY_MS = 5 * 60 * 1000;

// ---------- property lists ----------
const xml = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
function node(v) {
  if (Buffer.isBuffer(v)) return `<data>${v.toString('base64')}</data>`;
  if (Array.isArray(v)) return `<array>${v.map(node).join('')}</array>`;
  if (typeof v === 'boolean') return v ? '<true/>' : '<false/>';
  if (typeof v === 'number') return `<integer>${v}</integer>`;
  if (v && typeof v === 'object') return `<dict>${Object.entries(v).map(([k, x]) => `<key>${xml(k)}</key>${node(x)}`).join('')}</dict>`;
  return `<string>${xml(v)}</string>`;
}
export const plist = (v) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${node(v)}</plist>
`;

/** The same id every time, so sending a profile again replaces the one that's there. */
function stableUuid(name) {
  const h = crypto.createHash('sha256').update(name).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`.toUpperCase();
}

const payload = (type, id, content) => ({
  PayloadType: type, PayloadIdentifier: id, PayloadUUID: stableUuid(id), PayloadVersion: 1, ...content,
});
const profile = (id, name, payloads, extra = {}) => ({
  ...payload('Configuration', id, {}), PayloadDisplayName: name, PayloadOrganization: 'DeviceTrack', ...extra, PayloadContent: payloads,
});

export const lockProfile = (bundleId) => profile(LOCK_PROFILE, 'DeviceTrack: locked until check-in', [
  payload('com.apple.app.lock', `${LOCK_PROFILE}.app`, { App: { Identifier: bundleId } }),
]);
export const setupProfile = (bundleId) => profile(SETUP_PROFILE, 'DeviceTrack: may lock this device', [
  payload('com.apple.applicationaccess', `${SETUP_PROFILE}.restrictions`, { autonomousSingleAppModePermittedAppIDs: [bundleId] }),
]);

/** What joins a device to the MDM. `identity` is the device's own certificate and key, so keep the file private. */
export function enrollmentProfile({ serverUrl, topic, identity, password, deviceName }) {
  const identityId = `${PREFIX}.mdm.identity`;
  return profile(`${PREFIX}.mdm`, 'DeviceTrack management', [
    payload('com.apple.security.pkcs12', identityId, {
      PayloadDisplayName: 'Device identity', PayloadCertificateFileName: 'identity.p12', PayloadContent: identity, Password: password,
    }),
    payload('com.apple.mdm', `${PREFIX}.mdm.mdm`, {
      ServerURL: serverUrl, Topic: topic, SignMessage: true, CheckOutWhenRemoved: true,
      IdentityCertificateUUID: stableUuid(identityId),
      // Only: see profiles (1), install and remove profiles (2), read device details (16).
      // Never erase, clear the passcode or manage apps, even if this server is broken into.
      AccessRights: 1 + 2 + 16,
    }),
  ], { PayloadDescription: `Lets DeviceTrack lock ${deviceName} until someone checks in. It can't erase the device or see what's on it.` });
}

// ---------- what the device answers ----------
const decode = (b64) => Buffer.from(String(b64 || ''), 'base64').toString('utf8');
const unxml = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
function whyFailed(raw) {
  const m = /<key>USEnglishDescription<\/key>\s*<string>([^<]*)/.exec(raw) || /<key>LocalizedDescription<\/key>\s*<string>([^<]*)/.exec(raw);
  return m ? unxml(m[1]).slice(0, 200) : 'the device refused it';
}

/** Where NanoMDM reports. Every message is signed, so it doesn't matter that anyone can reach it. */
export function createMdmWebhook(mdm) {
  const router = express.Router();
  router.post('/', express.raw({ type: () => true, limit: '2mb' }), async (req, res) => {
    try {
      const ok = Buffer.isBuffer(req.body) && await mdm.webhook(req.body, req.get('x-hmac-signature'));
      res.sendStatus(ok ? 200 : 403);
    } catch (e) { console.error('[mdm]', e.message); res.sendStatus(500); }
  });
  return router;
}

export const nullMdm = {
  enabled: false,
  checkedOut: async () => {}, returned: async () => {}, maintenance: async () => {}, removing: async () => {},
  phoneLock: async () => {}, reconcile: async () => {}, status: () => ({ enabled: false }),
};

export function createMdm({ store, config, identity, fetch: http = globalThis.fetch, clock = () => new Date() }) {
  const c = config;
  if (!c?.url || !c.apiKey || !c.webhookKey || !c.bundleId) return nullMdm;
  const auth = `Basic ${Buffer.from(`nanomdm:${c.apiKey}`).toString('base64')}`;
  const base = c.url.replace(/\/+$/, '');
  const cert = { expires: null, error: null };

  async function nano(method, path, body) {
    const res = await http(base + path, { method, body, headers: { Authorization: auth }, signal: AbortSignal.timeout(10000) });
    const text = await res.text();
    if (!res.ok) throw new Error(`NanoMDM ${res.status}: ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { return {}; }
  }

  // One thing at a time per device, so a lock and an unlock are never sent in the wrong order.
  const lines = new Map();
  function inLine(id, fn) {
    const next = (lines.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
    lines.set(id, next);
    const done = () => { if (lines.get(id) === next) lines.delete(id); };
    next.then(done, done);
    return next;
  }

  /** The command's own id says what it was, so an answer is understood even if something newer was sent since. */
  async function enqueue(d, kind, command) {
    const uuid = `${kind}-${crypto.randomUUID()}`;
    await nano('PUT', `/v1/enqueue/${encodeURIComponent(d.mdm_id)}`, plist({ CommandUUID: uuid, Command: command }));
    return uuid;
  }

  async function sendLock(d, lock) {
    try {
      const uuid = await enqueue(d, lock ? 'lock' : 'unlock', lock
        ? { RequestType: 'InstallProfile', Payload: Buffer.from(plist(lockProfile(c.bundleId))) }
        : { RequestType: 'RemoveProfile', Identifier: LOCK_PROFILE });
      await store.setMdm(d.id, { mdm_sent: lock, mdm_command: uuid, mdm_sent_at: clock(), mdm_error: null });
    } catch (e) { // mdm_sent keeps its old value, so the background check tries again
      await store.setMdm(d.id, { mdm_error: "Couldn't reach the MDM server. Trying again." });
      console.error('[mdm]', e.message);
    }
  }

  /** Sends whatever is needed for the device to be as it should be. */
  async function settle(id) {
    const d = await store.getDevice(id);
    if (!d?.mdm_id) return;
    if (d.mdm_want !== (d.mdm_sent ?? d.mdm_locked)) await sendLock(d, d.mdm_want);
  }
  const want = (id, lock, more = {}) => inLine(id, async () => {
    const d = await store.getDevice(id);
    if (!d?.mdm_id) return;
    await store.setMdm(id, { mdm_want: lock, ...more });
    await settle(id);
  });

  async function setUp(d) {
    try {
      const uuid = await enqueue(d, 'setup', { RequestType: 'InstallProfile', Payload: Buffer.from(plist(setupProfile(c.bundleId))) });
      await store.setMdm(d.id, { mdm_setup: 'sent', mdm_setup_at: clock(), mdm_error: null });
      await enqueue(d, 'info', { RequestType: 'DeviceInformation', Queries: ['IsSupervised', 'OSVersion'] });
      return uuid;
    } catch (e) {
      await store.setMdm(d.id, { mdm_error: "Couldn't reach the MDM server. Trying again." });
      console.error('[mdm]', e.message);
    }
  }

  /** In the address each device calls, so the webhook knows which record it is, and nobody can claim another. */
  const mark = (id) => crypto.createHmac('sha256', c.webhookKey).update(`device:${id}`).digest('hex').slice(0, 32);
  const same = (a, b) => {
    const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''));
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  };

  async function joined(ev, mdmId) {
    const id = Number(ev.url_params?.d);
    if (!Number.isInteger(id) || !same(ev.url_params?.k, mark(id))) return console.warn('[mdm] enrollment from an unknown address, ignored');
    const d = await store.getDevice(id);
    if (!d) return console.warn(`[mdm] device #${id} was removed; enrollment ignored`);
    await inLine(id, async () => {
      await store.linkMdm(id, mdmId, clock());
      await store.logEvent({ action: 'mdm', device: d, actor: 'phone', detail: 'joined our MDM' }, clock());
    });
  }

  async function answered(ev, mdmId) {
    const [kind] = String(ev.command_uuid || '').split('-');
    if (!['lock', 'unlock', 'setup', 'info'].includes(kind) || !['Acknowledged', 'Error', 'CommandFormatError'].includes(ev.status)) return; // Idle, NotNow: it comes back
    const found = await store.deviceByMdm(mdmId);
    if (!found) return;
    await inLine(found.id, async () => {
      const d = await store.getDevice(found.id);
      if (!d) return;
      const ok = ev.status === 'Acknowledged';
      const raw = decode(ev.raw_payload);
      const latest = ev.command_uuid === d.mdm_command ? { mdm_command: null } : {};
      if (kind === 'info' && ok) {
        const m = /<key>IsSupervised<\/key>\s*<(true|false)\s*\/>/.exec(raw);
        if (m) await store.setMdm(d.id, { mdm_supervised: m[1] === 'true' });
      } else if (kind === 'setup') {
        await store.setMdm(d.id, ok ? { mdm_setup: 'ok' } : { mdm_setup: 'failed', mdm_error: `Setup failed: ${whyFailed(raw)}` });
      } else if (kind === 'lock') {
        if (ok) await store.setMdm(d.id, { mdm_locked: true, ...latest });
        // Asking again won't help until something changes, so stop wanting it, and say why.
        else await store.setMdm(d.id, { ...latest, ...(latest.mdm_command === null ? { mdm_want: false, mdm_sent: d.mdm_locked } : {}), mdm_error: `Lock failed: ${whyFailed(raw)}` });
      } else if (kind === 'unlock') {
        // Refused although it was never locked: there was nothing to remove.
        if (ok || !d.mdm_locked) await store.setMdm(d.id, { mdm_locked: false, ...latest });
        else await store.setMdm(d.id, { ...latest, ...(latest.mdm_command === null ? { mdm_sent: true } : {}), mdm_error: `Unlock failed: ${whyFailed(raw)}. Trying again.` });
      }
    });
  }

  const mdm = {
    enabled: true,

    // ---------- called by the service ----------
    checkedOut: (id) => want(id, false, { mdm_open: false, mdm_self_locked: false }),
    /** `onPhone`: returned in the app, which locks itself. Otherwise lock it from here. */
    returned: async (id, { onPhone }) => { if (!onPhone) await want(id, true, { mdm_open: false }); },
    maintenance: (id, on) => want(id, !on, on ? { mdm_self_locked: false } : {}),
    /** Before a record is deleted: never leave a phone locked that nobody can see any more. */
    removing: (id) => want(id, false),
    /** The app says whether it could lock itself. If it couldn't, lock it from here. */
    async phoneLock(id, locked) {
      await inLine(id, async () => {
        const d = await store.getDevice(id);
        if (!d?.mdm_id || d.holder_id) return; // checked in since
        await store.setMdm(id, { mdm_self_locked: locked, ...(!locked && mdm.lockWhenFree(d) ? { mdm_want: true } : {}) });
        await settle(id);
      });
    },

    // ---------- dashboard ----------
    async unlock(id) { await want(id, false, { mdm_open: true, mdm_self_locked: false }); },
    async lock(id) { await want(id, true, { mdm_open: false }); },

    /** Should the app lock itself while nobody has the phone? */
    lockWhenFree: (d) => Boolean(d.mdm_id && d.mdm_setup === 'ok' && !d.maintenance && !d.mdm_open),

    view(d) {
      if (d.platform !== 'ios' || !d.tracked) return null;
      return {
        managed: Boolean(d.mdm_id), since: d.mdm_since, supervised: d.mdm_supervised,
        ready: d.mdm_setup === 'ok', locked: Boolean(d.mdm_id && (d.mdm_locked || d.mdm_self_locked)),
        waiting: Boolean(d.mdm_id && d.mdm_command), open: d.mdm_open, error: d.mdm_error,
      };
    },

    /** Runs every few minutes: retries what failed, and nudges phones that haven't answered. */
    async reconcile() {
      const now = clock();
      const old = (at) => !at || now - new Date(at) > RETRY_MS;
      for (const { id } of await store.mdmDevices()) {
        await inLine(id, async () => {
          const d = await store.getDevice(id);
          if (!d?.mdm_id) return;
          if (!d.mdm_setup && old(d.mdm_since)) await setUp(d);
          await settle(id);
          const waiting = (d.mdm_command && old(d.mdm_sent_at)) || (d.mdm_setup === 'sent' && old(d.mdm_setup_at));
          if (waiting) await nano('GET', `/v1/push/${encodeURIComponent(d.mdm_id)}`).catch((e) => console.error('[mdm]', e.message));
        });
      }
      if (c.topic) {
        try {
          cert.expires = (await nano('GET', `/v1/pushcert?topic=${encodeURIComponent(c.topic)}`)).not_after ?? null;
          cert.error = null;
        } catch (e) { cert.error = "Can't reach the MDM server, or its Apple certificate isn't uploaded."; console.error('[mdm]', e.message); }
      }
    },
    status: () => ({ enabled: true, certExpires: cert.expires, error: cert.error }),

    // ---------- NanoMDM's webhook ----------
    /** `raw` is the body exactly as received, signed with the shared key. */
    async webhook(raw, signature) {
      const expected = crypto.createHmac('sha256', c.webhookKey).update(raw).digest('base64');
      if (!same(signature, expected)) return false;
      const event = JSON.parse(raw.toString('utf8'));
      const ev = event.checkin_event || event.acknowledge_event || {};
      const mdmId = ev.enrollment_id || ev.ids?.id || ev.udid;
      if (!mdmId) return true;
      if (event.topic === 'mdm.Authenticate') await joined(ev, mdmId);
      else if (event.topic === 'mdm.TokenUpdate') {
        const d = await store.deviceByMdm(mdmId);
        if (d) await inLine(d.id, async () => { const fresh = await store.getDevice(d.id); if (fresh?.mdm_id && !fresh.mdm_setup) await setUp(fresh); });
      } else if (event.topic === 'mdm.CheckOut') {
        const d = await store.deviceByMdm(mdmId);
        if (d) await inLine(d.id, async () => {
          await store.linkMdm(d.id, null, null);
          await store.logEvent({ action: 'mdm', device: d, actor: 'phone', detail: 'MDM was removed on the device, so it no longer locks' }, clock());
        });
      } else if (event.topic === 'mdm.Connect') await answered(ev, mdmId);
      return true;
    },

    /** The .mobileconfig that joins one device. */
    async profileFor(d) {
      const missing = [['MDM_TOPIC', c.topic], ['MDM_PUBLIC_URL', c.publicUrl], ['MDM_CA_CERT', c.caCert], ['MDM_CA_KEY', c.caKey]].filter(([, v]) => !v).map(([k]) => k);
      if (missing.length) throw new UserError(`The MDM isn't fully set up: ${missing.join(', ')} missing on the server.`);
      if (!/^https:\/\//.test(c.publicUrl)) throw new UserError('MDM_PUBLIC_URL must start with https://');
      const { p12, password } = await identity({ caCert: c.caCert, caKey: c.caKey, name: `DeviceTrack device ${d.id}` });
      const url = `${c.publicUrl.replace(/\/+$/, '')}/mdm?d=${d.id}&k=${mark(d.id)}`;
      return plist(enrollmentProfile({ serverUrl: url, topic: c.topic, identity: p12, password, deviceName: d.name }));
    },
  };
  return mdm;
}
