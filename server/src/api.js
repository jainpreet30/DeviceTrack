// REST API used by the Android and iOS apps. Each phone authenticates with the
// token it received when it enrolled (Authorization: Bearer <token>).
import crypto from 'node:crypto';
import express from 'express';
import { officeForIp } from './offices.js';
import { UserError } from './service.js';
import { MAX, limited, personName } from './limits.js';

const PLATFORMS = new Set(['android', 'ios']);
const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

export function createApiRouter({ store, service, config }) {
  const router = express.Router();
  router.use(express.json({ limit: '32kb' }));

  /** Setup helper: shows the public IP the server sees, to fill in OFFICES. */
  router.get('/ip', (req, res) => {
    const office = officeForIp(req.ip, config.offices);
    res.json({ ip: req.ip, office: office ? { id: office.id, name: office.name } : null });
  });

  router.post('/enroll', async (req, res) => {
    if (!config.enrollKey) return res.status(503).json({ error: 'ENROLL_KEY is not set on the server.' });
    const b = req.body || {};
    if (!safeEqual(str(b.enrollKey, 200), config.enrollKey)) return res.status(403).json({ error: 'Wrong enrollment key.' });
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
    service.changed();
    res.json({ deviceId: device.id, token, state: await service.state(device.id) });
  });

  // Everything below needs a device token.
  router.use(async (req, res, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(req.get('authorization') || '');
    const device = m ? await store.deviceByToken(m[1].trim()) : null;
    if (!device) return res.status(401).json({ error: 'Device not enrolled (or it was removed). Enroll again.' });
    req.device = device;
    next();
  });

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

  router.post('/checkout', async (req, res) => {
    await service.report(req.device, req.ip);
    await service.checkout(req.device.id, str(req.body?.userId, MAX.id), 'app', { office: pickedOffice(req), agoMs: agoMs(req) });
    res.json(await service.state(req.device.id));
  });

  /**
   * "My name isn't in the list": adds the developer (or reuses an existing one with the
   * same name) and checks the phone out to them. The dashboard picks it up on its next poll.
   */
  router.post('/checkout-new', async (req, res) => {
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
    await service.checkout(req.device.id, user.id, 'app', { office, agoMs: agoMs(req) });
    res.json(await service.state(req.device.id));
  });

  router.post('/return', async (req, res) => {
    await service.report(req.device, req.ip);
    // "idle": the phone returned itself because nobody used it. It says who it thinks has it.
    const idle = req.body?.reason === 'idle';
    await service.giveBack(req.device.id, { reason: idle ? 'idle' : 'returned', via: idle ? 'rule' : 'app',
      expect: idle ? { id: str(req.body.userId, MAX.id), name: str(req.body.name, 200) } : null,
      office: pickedOffice(req), agoMs: agoMs(req) });
    res.json(await service.state(req.device.id));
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
