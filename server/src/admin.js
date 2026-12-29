// API for the web dashboard (public/index.html). Protected by DASHBOARD_PASSWORD,
// sent by the page as the X-Dashboard-Key header.
import crypto from 'node:crypto';
import express from 'express';
import { officeName } from './offices.js';
import { isStale } from './format.js';
import { UserError } from './service.js';
import { MAX, limited, personName } from './limits.js';

const PLATFORMS = new Set(['android', 'ios']);
const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);

function safeEqual(a, b) {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

/** What the dashboard shows for one device. Never includes tokens, IPs or push tokens. */
export function publicDevice(d, { offices, missingDays, mdm = null, ring = null, locate = null, ios = null, now = new Date() }) {
  const status = d.maintenance ? 'maintenance' : d.holder_id ? 'checked_out' : 'available';
  return {
    id: d.id,
    name: d.name,
    assetTag: d.asset_tag,
    notes: d.notes,
    platform: d.platform,
    model: d.model,
    manufacturer: d.manufacturer,
    osVersion: d.os_version,
    tracked: d.tracked,
    status,
    office: d.office ? { id: d.office, name: officeName(offices, d.office) } : null,
    lastOffice: d.last_office ? { id: d.last_office, name: officeName(offices, d.last_office) } : null,
    holder: d.holder_id ? { id: d.holder_id, name: d.holder_name, since: d.held_since } : null,
    battery: d.battery,
    charging: d.charging,
    lastSeen: d.last_seen,
    lastUnlock: d.last_unlock_at,
    stale: d.tracked ? isStale(d, missingDays, now) : false,
    createdAt: d.created_at,
    mdm: mdm?.enabled ? mdm.view(d) : null,
    ring: ring?.view(d) ?? null,
    pushProblem: d.platform === 'ios' && d.tracked ? ios?.problem(d) ?? null : null,
    wifiOff: d.wifi_off,
    locate: locate?.view(d) ?? null,
  };
}

export function createAdminRouter({ store, service, config }) {
  const router = express.Router();
  router.use(express.json({ limit: '32kb' }));
  const opts = () => ({ offices: config.offices, missingDays: config.rules.missingDays, mdm: service.mdm, ring: service.ring, locate: service.locate, ios: service.ios });

  router.use((req, res, next) => {
    if (!config.dashboardPassword) {
      return res.status(503).json({ error: 'The dashboard is turned off. Set DASHBOARD_PASSWORD on the server and restart it.' });
    }
    if (!safeEqual(req.get('x-dashboard-key') || '', config.dashboardPassword)) {
      return res.status(401).json({ error: 'Wrong dashboard password.' });
    }
    // Who is using the dashboard, for the activity log. Typed at sign-in; informational only.
    const who = str(req.get('x-dashboard-user'), 40);
    req.actor = who ? `dashboard: ${who}` : 'dashboard';
    next();
  });

  const deviceOr404 = async (id) => {
    const d = await store.getDevice(Number(id));
    if (!d) throw new UserError('Device not found.');
    return d;
  };
  const officeIds = () => new Set(config.offices.map((o) => o.id));

  /** Everything the dashboard needs in one request (it polls this). */
  router.get('/snapshot', async (req, res) => {
    const now = new Date();
    const [devices, developers, events] = await Promise.all([store.listDevices(), store.listAllUsers(), store.listEvents({ limit: 300 })]);
    res.json({
      devices: devices.map((d) => publicDevice(d, { ...opts(), now })),
      developers,
      events,
      offices: config.offices.map((o) => ({ id: o.id, name: o.name })),
      chat: config.chat,
      mdm: service.mdm.status(),
      rules: { autoReturnHours: config.rules.autoReturnHours, remindAfterHours: config.rules.remindAfterHours, missingDays: config.rules.missingDays },
      serverTime: now,
    });
  });

  // ---------- devices ----------
  router.post('/devices', async (req, res) => {
    const b = req.body || {};
    const name = limited(b.name, 'Name', MAX.deviceName);
    const platform = str(b.platform)?.toLowerCase();
    if (!name) throw new UserError('Name is required.');
    if (!PLATFORMS.has(platform)) throw new UserError('Platform must be Android or iOS.');
    const office = str(b.office, 40) || null;
    if (office && !officeIds().has(office)) throw new UserError('Unknown office.');
    const device = await store.addManualDevice({
      name, platform, model: limited(b.model, 'Model', MAX.model), manufacturer: str(b.manufacturer),
      osVersion: limited(b.osVersion, 'OS version', MAX.osVersion),
      office, assetTag: limited(b.assetTag, 'Asset tag', MAX.assetTag), notes: limited(b.notes, 'Notes', MAX.notes),
    });
    await store.logEvent({ action: 'added', device, actor: req.actor, detail: 'added by hand (no app)' });
    service.changed();
    res.json({ device: publicDevice(device, opts()) });
  });

  router.patch('/devices/:id', async (req, res) => {
    const before = await deviceOr404(req.params.id);
    const b = req.body || {};
    const patch = {
      name: limited(b.name, 'Name', MAX.deviceName, before.name),
      assetTag: limited(b.assetTag, 'Asset tag', MAX.assetTag, before.asset_tag),
      notes: limited(b.notes, 'Notes', MAX.notes, before.notes),
      model: limited(b.model, 'Model', MAX.model, before.model),
      osVersion: limited(b.osVersion, 'OS version', MAX.osVersion, before.os_version),
      maintenance: typeof b.maintenance === 'boolean' ? b.maintenance : undefined,
      wifiOff: typeof b.wifiOff === 'boolean' ? b.wifiOff : undefined,
    };
    if (patch.wifiOff !== undefined && !(before.platform === 'android' && before.tracked)) throw new UserError('Only Android phones with the app can do this.');
    if (b.name !== undefined && !patch.name) throw new UserError('Name cannot be empty.');
    if (b.office !== undefined) {
      if (before.tracked) throw new UserError('This phone reports its own office from its network.');
      patch.office = str(b.office, 40) || null;
      if (patch.office && !officeIds().has(patch.office)) throw new UserError('Unknown office.');
    }
    if (patch.maintenance && before.holder_id) {
      await service.giveBack(before.id, { reason: 'returned', via: 'dashboard', actor: req.actor });
    }
    const device = await store.updateDevice(before.id, patch);
    if (patch.maintenance !== undefined && patch.maintenance !== before.maintenance) {
      service.mdm.maintenance(before.id, patch.maintenance).catch((e) => console.error('[mdm]', e.message));
    }
    if (patch.wifiOff !== undefined && patch.wifiOff !== before.wifi_off) service.ring.poke(before.id);
    const changes = [];
    if (patch.name && patch.name !== before.name) changes.push(`renamed from "${before.name}"`);
    if (patch.maintenance !== undefined && patch.maintenance !== before.maintenance) changes.push(patch.maintenance ? 'moved to maintenance' : 'back in service');
    for (const [k, label] of [['assetTag', 'asset tag'], ['notes', 'notes'], ['model', 'model'], ['osVersion', 'OS version']]) {
      const col = { assetTag: 'asset_tag', notes: 'notes', model: 'model', osVersion: 'os_version' }[k];
      if (b[k] !== undefined && (patch[k] || null) !== (before[col] || null)) changes.push(`${label} updated`);
    }
    if (patch.wifiOff !== undefined && patch.wifiOff !== before.wifi_off) changes.push(`Wi-Fi ${patch.wifiOff ? 'goes off' : 'stays on'} after a return`);
    if (patch.office !== undefined && patch.office !== before.last_office) changes.push(`office set to ${patch.office ? officeName(config.offices, patch.office) : 'none'}`);
    if (changes.length) await store.logEvent({ action: 'edited', device, actor: req.actor, detail: changes.join(', ') });
    service.changed();
    res.json({ device: publicDevice(device, opts()) });
  });

  router.post('/devices/:id/checkout', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const userId = str(req.body?.userId, MAX.id);
    if (!userId) throw new UserError('Pick a developer.');
    await service.checkout(d.id, userId, 'dashboard', { actor: req.actor });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  router.post('/devices/:id/return', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    await service.giveBack(d.id, { reason: 'returned', via: 'dashboard', actor: req.actor });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  // Apple may take a while, and a ring is repeated: the dashboard doesn't wait for it.
  const later = (p) => { p.catch((e) => console.error('[push]', e?.message || e)); };

  /** Makes it sound an alarm, or stops that. */
  router.post('/devices/:id/ring', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const on = req.body?.on;
    if (typeof on !== 'boolean') throw new UserError('on must be true or false.');
    const view = service.ring.view(d);
    if (!view) throw new UserError('Only phones with the app can ring.');
    if (on && !view.supported) throw new UserError(`Update the DeviceTrack app on ${d.name} first.`);
    await (on ? service.ring.start(d.id) : service.ring.stop(d.id));
    later(on ? service.ios.ring(d.id) : service.ios.hush(d.id));
    if (on) await store.logEvent({ action: 'ring', device: d, actor: req.actor, detail: 'ringing it to find it' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  /** Asks the phone where it is, or takes that back. */
  router.post('/devices/:id/locate', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const on = req.body?.on;
    if (typeof on !== 'boolean') throw new UserError('on must be true or false.');
    const view = service.locate.view(d);
    if (!view) throw new UserError('Only phones with the app can send their location.');
    if (on && !view.supported) throw new UserError(`Update the DeviceTrack app on ${d.name} first.`);
    await (on ? service.locate.start(d.id, req.actor) : service.locate.stop(d.id));
    if (on) later(service.ios.locate(d.id));
    service.ring.poke(d.id);
    if (on) await store.logEvent({ action: 'location', device: d, actor: req.actor, detail: 'asked where it is' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  /** Names the Wi-Fi access point the phone was on, for every phone seen there. Empty removes the name. */
  router.post('/devices/:id/wifi-point', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const name = limited(req.body?.name, 'Name', MAX.wifiPoint);
    if (name === undefined) throw new UserError('Type a name.');
    if (!d.loc_bssid || req.body.bssid !== d.loc_bssid) throw new UserError('The phone is on another Wi-Fi point now. Check it and try again.');
    await store.nameWifiPoint(d.loc_bssid, name);
    await store.logEvent({ action: 'location', device: d, actor: req.actor, detail: name ? `named its Wi-Fi point \u201c${name}\u201d` : 'removed the name of its Wi-Fi point' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  router.delete('/devices/:id', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    await service.mdm.removing(d.id);
    await store.deleteDevice(d.id);
    await store.logEvent({ action: 'removed', device: d, userName: d.holder_name ?? null, actor: req.actor,
      detail: d.holder_id ? `was checked out to ${d.holder_name}` : null });
    service.changed();
    res.json({ ok: true });
  });

  // ---------- our own MDM ----------
  const managedOr400 = async (id) => {
    const d = await deviceOr404(id);
    if (!service.mdm.enabled) throw new UserError('The MDM is not turned on.');
    if (!service.mdm.view(d)?.managed) throw new UserError('The lock is not set up for this device yet.');
    return d;
  };

  /** Holds the device's private key: only over this password-protected API, and never cached. */
  router.get('/devices/:id/mdm-profile', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    if (!service.mdm.profileFor) throw new UserError('Our own MDM is not turned on.');
    if (!service.mdm.view(d)) throw new UserError('Install DeviceTrack on this iPhone or iPad and enroll it first.');
    const profile = await service.mdm.profileFor(d);
    await store.logEvent({ action: 'mdm', device: d, actor: req.actor, detail: 'setup profile downloaded' });
    res.set({ 'Content-Type': 'application/x-apple-aspen-config', 'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="devicetrack-${d.id}.mobileconfig"` }).send(profile);
  });

  // Managed by Apple Business: one profile to upload there, and a switch per device.
  router.get('/ios-lock-profile', (req, res) => {
    if (!service.mdm.permissionProfile) throw new UserError('Apple Business mode is not turned on (IOS_LOCK=apple-business).');
    res.set({ 'Content-Type': 'application/x-apple-aspen-config', 'Cache-Control': 'no-store',
      'Content-Disposition': 'attachment; filename="devicetrack-lock-permission.mobileconfig"' }).send(service.mdm.permissionProfile());
  });

  router.post('/devices/:id/self-lock', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    if (!service.mdm.turnOn) throw new UserError('Apple Business mode is not turned on (IOS_LOCK=apple-business).');
    if (typeof req.body?.on !== 'boolean') throw new UserError('on must be true or false.');
    if (!service.mdm.view(d)) throw new UserError('Install DeviceTrack on this iPhone or iPad and enroll it first.');
    await service.mdm.turnOn(d.id, req.body.on);
    await store.logEvent({ action: 'mdm', device: d, actor: req.actor, detail: req.body.on ? 'lock until check-in turned on' : 'lock until check-in turned off' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  router.post('/devices/:id/unlock', async (req, res) => {
    const d = await managedOr400(req.params.id);
    await service.mdm.unlock(d.id);
    await store.logEvent({ action: 'mdm', device: d, actor: req.actor, detail: 'unlocked until the next check-in' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  router.post('/devices/:id/lock', async (req, res) => {
    const d = await managedOr400(req.params.id);
    if (d.holder_id) throw new UserError(`${d.holder_name} has it. Mark it as returned to lock it.`);
    if (d.maintenance) throw new UserError('It is in maintenance.');
    await service.mdm.lock(d.id);
    await store.logEvent({ action: 'mdm', device: d, actor: req.actor, detail: 'locked until check-in' });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  // ---------- developers ----------
  router.post('/developers', async (req, res) => {
    const name = personName(req.body?.name);
    if (!name) throw new UserError('Name is required.');
    const user = await store.addManualUser(name);
    await store.logEvent({ action: 'developer', userName: user.name, actor: req.actor, detail: 'added' });
    res.json({ developer: user });
  });

  router.patch('/developers/:id', async (req, res) => {
    const before = await store.getUser(req.params.id);
    if (!before) throw new UserError('Developer not found.');
    const name = personName(req.body?.name, 'Name', before.name);
    const active = typeof req.body?.active === 'boolean' ? req.body.active : undefined;
    if (req.body?.name !== undefined && !name) throw new UserError('Name cannot be empty.');
    if (active === false && before.active) {
      // Nobody inactive should still hold phones.
      for (const d of await store.devicesHeldBy(before.id)) {
        await service.giveBack(d.id, { reason: 'returned', via: 'dashboard', actor: req.actor });
      }
    }
    await store.updateUser(before.id, { name, active });
    const detail = [name && name !== before.name && `renamed from "${before.name}"`,
      active === false && before.active && 'deactivated', active === true && !before.active && 'reactivated'].filter(Boolean).join(', ');
    if (detail) await store.logEvent({ action: 'developer', userName: name || before.name, actor: req.actor, detail });
    service.changed();
    res.json({ developer: await store.getUser(before.id) });
  });

  router.use((err, req, res, _next) => {
    if (err instanceof UserError) return res.status(400).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error('[dashboard]', err);
    res.status(500).json({ error: 'Server error.' });
  });

  return router;
}
