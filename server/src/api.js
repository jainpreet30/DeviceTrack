// REST API used by the Android and iOS apps. Each phone authenticates with the
// token it received when it enrolled (Authorization: Bearer <token>).
import express from 'express';
import { officeForIp } from './offices.js';
import { UserError } from './service.js';
import { MAX, limited, personName } from './limits.js';
import { PHONE_STATES } from './ring.js';
import { WIFI_STATES } from './wifi.js';
import { infoChanged, parseInfo } from './info.js';
import { TOO_MANY, createEnrollKey, createLimiter } from './auth.js';

const PLATFORMS = new Set(['android', 'ios']);
const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

export function createApiRouter({ store, service, config, enrollKey = createEnrollKey({ store, envKey: config.enrollKey }) }) {
  const limiter = createLimiter();
  const router = express.Router();
  router.use(express.json({ limit: '32kb' }));

  /** Setup helper: shows the public IP the server sees, to fill in OFFICES. */
  router.get('/ip', (req, res) => {
    const office = officeForIp(req.ip, config.offices);
    res.json({ ip: req.ip, office: office ? { id: office.id, name: office.name } : null });
  });

  router.post('/enroll', async (req, res) => {
    const keyState = await enrollKey.status();
    if (keyState === 'missing') return res.status(503).json({ error: 'ENROLL_KEY is not set on the server.' });
    if (keyState === 'off') return res.status(403).json({ error: 'Adding phones is turned off. Ask an admin to turn it on, on the dashboard.' });
    if (limiter.blocked(req.ip)) return res.status(429).json({ error: TOO_MANY });
    const b = req.body || {};
    if (!(await enrollKey.matches(str(b.enrollKey, 200)))) {
      limiter.failed(req.ip);
      return res.status(403).json({ error: 'Wrong enrollment key.' });
    }
    const platform = str(b.platform).toLowerCase();
    if (!PLATFORMS.has(platform)) return res.status(400).json({ error: 'platform must be android or ios.' });
    const name = limited(b.name, 'Device name', MAX.deviceName)
      || [str(b.manufacturer), str(b.model)].filter(Boolean).join(' ').slice(0, MAX.deviceName) || 'Unnamed device';
    const { device, token } = await store.enrollDevice({
      name, platform, model: str(b.model), manufacturer: str(b.manufacturer),
      osVersion: str(b.osVersion, 40), hardwareId: str(b.hardwareId, 200),
    });
    await service.report(device, req.ip);
    await store.logEvent({ action: 'enrolled', device, actor: 'phone', detail: [device.manufacturer, device.model].filter(Boolean).join(' ') || null });
    service.enrolled(device);
    res.json({ deviceId: device.id, token, state: await service.state(device.id) });
  });

  // Everything below needs a device token.
  router.use(async (req, res, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const device = m ? await store.deviceByToken(m[1].trim()) : null;
    if (!device) return res.status(401).json({ error: 'Device not enrolled (or it was removed). Enroll again.' });
    req.device = device;
    const info = parseInfo(req.get('x-dt-info'));
    if (info && infoChanged(device, info, Date.now())) await store.saveInfo(device.id, info);
    next();
  });

  /** A check-in or return the phone sends again, because our answer got lost, is only counted once. */
  const once = (handle) => async (req, res) => {
    const id = str(req.body?.actionId, 60);
    if (id && await store.seenAction(req.device.id, id)) await service.report(req.device, req.ip);
    else {
      await handle(req);
      if (id) await store.rememberAction(req.device.id, id);
    }
    res.json(await service.state(req.device.id));
  };

  /** { id } | { name } | null for "no project", or undefined from app versions without projects. */
  const pickedProject = (req) => {
    const b = req.body || {};
    if (typeof b.projectName === 'string' && b.projectName.trim()) return { name: b.projectName };
    if (typeof b.projectId === 'string') return b.projectId ? { id: b.projectId } : null;
    return undefined;
  };

  const reportBody = (b = {}) => ({
    battery: Number.isInteger(b.battery) ? b.battery : undefined,
    charging: typeof b.charging === 'boolean' ? b.charging : undefined,
    trigger: str(b.trigger, 40) || undefined,
    unlock: b.inUse === true, // unlocked with the screen on right now
  });

  /** "I'm in …" at check-out, "I left it in …" at return: chosen on the phone, optional. */
  const pickedOffice = (req) => str(req.body?.office, 40) || null;

  /** Set when the phone was offline: how long ago this really happened. */
  const agoMs = (req) => (Number.isFinite(req.body?.agoMs) ? Math.max(0, req.body.agoMs) : 0);

  router.get('/state', async (req, res) => {
    await service.report(req.device, req.ip);
    res.json(await service.state(req.device.id));
  });

  /** Android calls this on every unlock; the answer decides whether to show the check-in screen. */
  router.post('/unlock', async (req, res) => {
    await service.report(req.device, req.ip, { ...reportBody(req.body), unlock: true });
    res.json(await service.state(req.device.id));
  });

  router.post('/heartbeat', async (req, res) => {
    await service.report(req.device, req.ip, reportBody(req.body));
    res.json(await service.state(req.device.id));
  });

  router.post('/checkout', once(async (req) => {
    await service.report(req.device, req.ip);
    await service.checkout(req.device.id, str(req.body?.userId, MAX.id), 'app', { office: pickedOffice(req), agoMs: agoMs(req), project: pickedProject(req) });
  }));

  /**
   * "My name isn't in the list": adds the developer (or reuses an existing one with the
   * same name) and checks the phone out to them. The dashboard picks it up on its next poll.
   */
  router.post('/checkout-new', once(async (req) => {
    const name = str(req.body?.name, 200).replace(/\s+/g, ' ');
    if (name.length < 2) throw new UserError('Please enter your name.');
    const office = pickedOffice(req);
    if (office && !config.offices.some((o) => o.id === office)) throw new UserError('Unknown office.'); // before adding anyone
    await service.report(req.device, req.ip);
    let user = await store.findUserByName(name);
    if (user && !user.active) throw new UserError(`“${user.name}” was turned off on the dashboard. Ask an admin to turn it back on.`);
    if (!user) {
      personName(name, 'Your name'); // only for new people: longer names from before keep working
      user = await store.addManualUser(name);
      await store.logEvent({ action: 'developer', device: req.device, userName: user.name, actor: 'phone', detail: 'added from the phone' });
    }
    await service.checkout(req.device.id, user.id, 'app', { office, agoMs: agoMs(req), project: pickedProject(req) });
  }));

  /** The holder changed what they're working on. */
  router.post('/project', once(async (req) => {
    await service.report(req.device, req.ip);
    await service.setProject(req.device.id, pickedProject(req) ?? null, { userId: str(req.body?.userId, MAX.id) || null, name: str(req.body?.name, 200) || null });
  }));

  router.post('/return', once(async (req) => {
    await service.report(req.device, req.ip);
    // "idle": the phone returned itself because nobody used it. It says who it thinks has it.
    const idle = req.body?.reason === 'idle';
    await service.giveBack(req.device.id, { reason: idle ? 'idle' : 'returned', via: idle ? 'rule' : 'app',
      expect: idle ? { id: str(req.body.userId, MAX.id), name: str(req.body.name, 200) } : null,
      office: pickedOffice(req), agoMs: agoMs(req) });
  }));

  /** iPhone/iPad managed by our MDM: did the app manage to lock itself after a return? */
  router.post('/lock-state', async (req, res) => {
    if (typeof req.body?.locked !== 'boolean') return res.status(400).json({ error: 'locked must be true or false.' });
    await service.mdm.phoneLock(req.device.id, req.body.locked);
    res.json({ ok: true });
  });

  /**
   * Android keeps this open to hear at once when it should ring or say where it is (see ring.js). It sends what it
   * last heard. iPhones and iPads ask it without waiting, when a push woke them or the app is open: ?ring=<id or nothing>&wifiOff=0|1&locate=<id or nothing>&wifi=<id or nothing>&holder=<who it thinks has it>&wait=<seconds>
   */
  router.get('/commands', async (req, res) => {
    const id = req.device.id;
    if (!req.device.ring_ready) await store.setRingReady(id);
    const locates = req.query.locate !== undefined; // app versions before "Get location" don't send it
    if (locates && !req.device.loc_ready) await store.setLocateReady(id);
    const switches = req.query.wifi !== undefined && req.device.platform === 'android'; // versions before the Wi-Fi switch don't
    if (switches && !req.device.wifi_ready) await store.setWifiReady(id);
    await service.report(req.device, req.ip);
    const holds = req.query.holder !== undefined; // app versions before 1.3 don't
    const commands = (d) => ({ ...service.commands(d), ...(holds ? { holder: d.holder_id ?? '' } : {}) });
    const same = (c) => (!holds || c.holder === String(req.query.holder)) && (c.ring ?? '') === str(req.query.ring, 60) && c.wifiOffAfterReturn === (req.query.wifiOff === '1')
      && (!locates || (c.locate ?? '') === str(req.query.locate, 60)) && (!switches || (c.wifi?.id ?? '') === str(req.query.wifi, 60));
    const wait = Math.min(Math.max(Number(req.query.wait) || 0, 0), 300) * 1000;
    // Listen first, then look: a click in between isn't missed.
    const changed = wait ? service.ring.wait(id, wait, res) : null;
    let now = commands(await store.getDevice(id));
    if (changed && same(now)) {
      await changed;
      if (res.destroyed) return;
      const d = await store.getDevice(id);
      if (!d) return res.status(401).json({ error: 'This device was removed. Enroll again.' });
      now = commands(d);
    } else service.ring.poke(id);
    res.json(now);
  });

  /** "It's ringing", "someone found me", "nobody came". */
  router.post('/ring', async (req, res) => {
    const state = str(req.body?.state, 20);
    if (!PHONE_STATES.has(state)) return res.status(400).json({ error: 'state must be ringing, found or timeout.' });
    const news = await service.ring.report(req.device.id, str(req.body?.id, 60), state);
    // An iPhone that was offline heard the first alert only now: repeat it from here.
    if (news && state === 'ringing') service.ios.ring(req.device.id).catch((e) => console.error('[push]', e?.message || e));
    if (news && state !== 'ringing') {
      await store.logEvent({ action: 'ring', device: req.device, actor: 'phone', detail: state === 'found' ? 'found' : 'rang, but nobody stopped it' });
    }
    res.json({ ok: true });
  });

  /** Wi-Fi: "I'm about to switch it off", "done", or "it didn't work". */
  router.post('/wifi', async (req, res) => {
    const status = str(req.body?.status, 20);
    if (!WIFI_STATES.has(status)) return res.status(400).json({ error: 'status must be accepted, done or failed.' });
    if (await service.wifi.report(req.device.id, str(req.body?.id, 60), status)) service.ring.poke(req.device.id);
    res.json({ ok: true });
  });

  /** Where the phone is, while it's being tracked. */
  router.post('/location', async (req, res) => {
    if (await service.located(req.device, req.body ?? {}) === null) return res.status(400).json({ error: 'Not a usable location.' });
    res.json({ ok: true });
  });

  router.post('/push-token', async (req, res) => {
    const token = str(req.body?.token, 400);
    const env = str(req.body?.env, 20) === 'sandbox' ? 'sandbox' : 'production';
    if (!/^[0-9a-f]{32,400}$/i.test(token)) return res.status(400).json({ error: 'Invalid push token.' });
    await store.setPushToken(req.device.id, token, env);
    res.json({ ok: true });
  });

  router.post('/rename', async (req, res) => {
    const name = limited(req.body?.name, 'Device name', MAX.deviceName, req.device.name);
    if (!name) return res.status(400).json({ error: 'name is required.' });
    await store.renameDevice(req.device.id, name);
    service.changed();
    res.json(await service.state(req.device.id));
  });

  // Express 5 forwards rejected promises here.
  router.use((err, req, res, _next) => {
    if (err instanceof UserError) return res.status(400).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error('[api]', err);
    res.status(500).json({ error: 'Server error.' });
  });

  return router;
}
