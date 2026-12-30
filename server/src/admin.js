// API for the web dashboard (public/index.html). People sign in at /login and send the token they get as
// Authorization: Bearer. Until there are accounts, DASHBOARD_PASSWORD also works, there or as X-Dashboard-Key.
import express from 'express';
import { officeName } from './offices.js';
import { isStale } from './format.js';
import { IOS_OFFLINE_MINUTES, UserError } from './service.js';
import { MIN_PASSWORD, ROLES, TOO_MANY, createAuth, createEnrollKey, createLimiter, hashPassword, sameText } from './auth.js';
import { buildReport } from './reports.js';
import { compareVersions } from './info.js';
import { MAX, limited, personName } from './limits.js';
import { LOCATE_PROBLEMS } from './locate.js';

const PLATFORMS = new Set(['android', 'ios']);
const str = (v, max = 120) => (typeof v === 'string' ? v.trim().slice(0, max) : undefined);

/** What the dashboard shows for one device. Never includes tokens, IPs or push tokens. */
export function publicDevice(d, { offices, missingDays, mdm = null, ring = null, locate = null, ios = null, wifi = null, offlineAfterMinutes = 45, now = new Date() }) {
  const status = d.lost_at ? 'lost' : d.maintenance ? 'maintenance' : d.holder_id ? 'checked_out' : 'available';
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
    project: d.project_id ? { id: d.project_id, name: d.project_name } : null,
    lostAt: d.lost_at,
    // An iPhone only reports when it's used, so it gets a day.
    offline: d.tracked && (!d.last_seen || now - new Date(d.last_seen) > (d.platform === 'ios' ? IOS_OFFLINE_MINUTES : offlineAfterMinutes) * 60 * 1000),
    appVersion: d.app_version,
    pending: d.sync_pending ?? 0,
    syncedAt: d.synced_at,
    protection: d.protection,
    wifi: wifi?.view(d) ?? null,
    mobile: d.mobile_state,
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

/** What an admin should look at, most urgent first. */
export function alertsFor(devices, { remindAfterHours, now = new Date() }) {
  const newest = {};
  for (const d of devices) if (d.appVersion && compareVersions(d.appVersion, newest[d.platform]) > 0) newest[d.platform] = d.appVersion;
  const list = [];
  const add = (d, level, kind, text) => list.push({ deviceId: d.id, device: d.name, level, kind, text });
  for (const d of devices) {
    if (d.status === 'lost') { add(d, 'bad', 'lost', d.holder ? `Lost. Last with ${d.holder.name}` : 'Lost'); continue; }
    if (d.stale) add(d, 'bad', 'missing', 'Not heard from for days. Is the app still installed?');
    else if (d.offline) add(d, 'warn', 'offline', d.holder ? `Offline, with ${d.holder.name}` : 'Offline');
    if (d.mdm?.error) add(d, 'bad', 'lock', `Lock problem: ${d.mdm.error}`);
    if (d.pending) add(d, 'warn', 'sync', `${d.pending} check-in${d.pending === 1 ? '' : 's'} or returns not received yet`);
    if (d.holder && remindAfterHours > 0 && now - new Date(d.holder.since) > remindAfterHours * 3600 * 1000) add(d, 'warn', 'long', `With ${d.holder.name} for ${Math.floor((now - new Date(d.holder.since)) / 86400000)} days`);
    if (d.battery != null && d.battery <= 10 && !d.charging && !d.offline) add(d, 'warn', 'battery', `Battery ${d.battery}%`);
    if (d.locate?.on && d.locate.problem) add(d, 'bad', 'location', `Being tracked, but can\u2019t send its location: ${LOCATE_PROBLEMS[d.locate.problem]}`);
    else if (d.locate?.on && now - new Date(d.locate.askedAt) > 3 * 86400000) add(d, 'info', 'location', 'Location tracking has been on for days. Stop it if you no longer need it');
    if (d.protection === 'none') add(d, 'warn', 'protection', 'The app can be uninstalled. Allow \u201cLock the phone when returned\u201d on it');
    if (d.appVersion && compareVersions(d.appVersion, newest[d.platform]) < 0) add(d, 'info', 'version', `App ${d.appVersion}, newest is ${newest[d.platform]}`);
  }
  const order = { bad: 0, warn: 1, info: 2 };
  return list.sort((a, b) => order[a.level] - order[b.level]);
}

// What someone with the "developer" role may do. Anything not listed is for admins, also what's added later.
const DEVELOPER_MAY = [
  ['GET', /^\/snapshot$/], ['POST', /^\/(logout|me\/password)$/],
  ['POST', /^\/devices\/\d+\/(checkout|return|project)$/],
];

export function createAdminRouter({ store, service, config, auth = createAuth({ store, config }), enrollKey = createEnrollKey({ store, envKey: config.enrollKey }) }) {
  const router = express.Router();
  const limiter = createLimiter();
  router.use(express.json({ limit: '32kb' }));
  const opts = () => ({ offices: config.offices, missingDays: config.rules.missingDays, mdm: service.mdm, ring: service.ring, locate: service.locate, ios: service.ios, wifi: service.wifi, offlineAfterMinutes: config.rules.offlineAfterMinutes ?? 45 });

  router.get('/login', async (req, res) => res.json({ accounts: await auth.accountsExist() }));

  router.post('/login', async (req, res) => {
    if (limiter.blocked(req.ip)) return res.status(429).json({ error: TOO_MANY });
    const found = await auth.login(str(req.body?.username, MAX.username) || '', String(req.body?.password ?? '').slice(0, MAX.password));
    if (!found) {
      limiter.failed(req.ip);
      return res.status(401).json({ error: (await auth.accountsExist()) ? 'Wrong username or password.' : 'Wrong dashboard password.' });
    }
    res.json({ token: found.token, user: { name: found.user.name, role: found.user.role } });
  });

  router.use(async (req, res, next) => {
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '')?.[1];
    if (bearer) {
      req.user = await auth.session(bearer);
      if (!req.user) return res.status(401).json({ error: 'You were signed out. Sign in again.' });
      req.actor = `dashboard: ${req.user.name}`;
      if (req.user.role !== 'admin' && !DEVELOPER_MAY.some(([m, p]) => m === req.method && p.test(req.path))) {
        return res.status(403).json({ error: 'Only admins can do this.' });
      }
      return next();
    }
    if (!config.dashboardPassword && !(await auth.accountsExist())) {
      return res.status(503).json({ error: 'The dashboard is turned off. Set DASHBOARD_PASSWORD on the server and restart it.' });
    }
    const key = req.get('x-dashboard-key');
    if (key && limiter.blocked(req.ip)) return res.status(429).json({ error: TOO_MANY });
    if (!(await auth.sharedAllowed())) return res.status(401).json({ error: 'Sign in with your own account.' });
    if (!sameText(key || '', config.dashboardPassword)) {
      if (key) limiter.failed(req.ip);
      return res.status(401).json({ error: 'Wrong dashboard password.' });
    }
    // Who is using the dashboard, for the activity log. Typed at sign-in; informational only.
    const who = str(req.get('x-dashboard-user'), 40);
    req.actor = who ? `dashboard: ${who}` : 'dashboard';
    req.user = { id: null, name: who || 'dashboard', role: 'admin', tokenHash: '' };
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
    const admin = req.user.role === 'admin';
    const [rows, developers, events, projects] = await Promise.all([
      store.listDevices(), store.listAllUsers(), admin ? store.listEvents({ limit: 300 }) : [], store.listProjects()]);
    const devices = rows.map((d) => publicDevice(d, { ...opts(), now }));
    // Where a phone is exactly, and who changed what, is for admins.
    if (!admin) for (const d of devices) { d.locate = null; d.mdm = null; d.ring = null; }
    res.json({
      me: { name: req.user.name, username: req.user.username ?? null, role: req.user.role, shared: req.user.id == null },
      devices,
      projects,
      alerts: admin ? alertsFor(devices, { remindAfterHours: config.rules.remindAfterHours, now }) : [],
      developers,
      events,
      offices: config.offices.map((o) => ({ id: o.id, name: o.name })),
      chat: config.chat,
      mdm: service.mdm.status(),
      rules: { wifiOffAfterMinutes: config.rules.wifiOffAfterMinutes ?? 0, autoReturnHours: config.rules.autoReturnHours, remindAfterHours: config.rules.remindAfterHours, missingDays: config.rules.missingDays, offlineAfterMinutes: opts().offlineAfterMinutes },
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
    if (patch.wifiOff !== undefined && patch.wifiOff !== before.wifi_off) {
      await service.wifi.cancel(before);
      // Stay on from now on: also if it was switched off separately.
      if (!patch.wifiOff && before.wifi_state === 'off' && before.wifi_ready) await service.wifi.ask(before.id, true);
      service.ring.poke(before.id);
    }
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
    await service.checkout(d.id, userId, 'dashboard', { actor: req.actor, project: projectOf(req) });
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  /** { projectId: 3 }, or empty for none. */
  const projectOf = (req) => (req.body?.projectId === undefined ? undefined : req.body.projectId ? { id: String(req.body.projectId) } : null);

  router.post('/devices/:id/project', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    if (!d.holder_id) throw new UserError('Nobody has it.');
    res.json({ device: publicDevice(await service.setProject(d.id, projectOf(req) ?? null, { actor: req.actor }), opts()) });
  });

  router.post('/devices/:id/lost', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    if (typeof req.body?.on !== 'boolean') throw new UserError('on must be true or false.');
    res.json({ device: publicDevice(await service.setLost(d.id, req.body.on, req.actor), opts()) });
  });

  /** Switches Wi-Fi on or off. { on: null } takes a request back that the phone didn't hear yet. */
  router.post('/devices/:id/wifi', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const on = req.body?.on;
    const view = service.wifi.view(d);
    if (!view || view.control === 'unsupported') throw new UserError('Wi-Fi can only be switched on Android phones with the app.');
    if (on === null) await service.wifi.cancel(d);
    else {
      if (typeof on !== 'boolean') throw new UserError('on must be true, false or null.');
      if (view.control === 'update') throw new UserError(`Update the DeviceTrack app on ${d.name} first.`);
      if (!on && service.locate.isOn(d)) throw new UserError(`${d.name} is being tracked, so its Wi-Fi stays on. Stop location tracking first.`);
      await service.wifi.ask(d.id, on);
      await store.logEvent({ action: 'wifi', device: d, actor: req.actor, detail: `asked to turn Wi-Fi ${on ? 'on' : 'off'}` });
    }
    service.ring.poke(d.id);
    res.json({ device: publicDevice(await store.getDevice(d.id), opts()) });
  });

  // ---------- history and reports ----------
  router.get('/devices/:id/history', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    res.json({ sessions: await store.listSessions({ deviceId: d.id, limit: 200 }), events: await store.listEvents({ deviceId: d.id, limit: 100 }) });
  });

  /** from and to are times; to isn't included. */
  const period = (req) => {
    const from = new Date(String(req.query.from)), to = new Date(String(req.query.to));
    if (Number.isNaN(+from) || Number.isNaN(+to) || from >= to || to - from > 400 * 86400000) throw new UserError('Pick a period of up to a year.');
    return { from, to };
  };
  router.get('/reports', async (req, res) => res.json(await buildReport(store, period(req))));
  router.get('/sessions', async (req, res) => res.json({ sessions: await store.listSessions({ ...period(req), limit: 50000 }) }));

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

  /** Tracks where the phone is until that's stopped. Asking again gets a fresh place. */
  router.post('/devices/:id/locate', async (req, res) => {
    const d = await deviceOr404(req.params.id);
    const on = req.body?.on;
    if (typeof on !== 'boolean') throw new UserError('on must be true or false.');
    const view = service.locate.view(d);
    if (!view) throw new UserError('Only phones with the app can send their location.');
    if (on && !view.supported) throw new UserError(`Update the DeviceTrack app on ${d.name} first.`);
    await (on ? service.track(d, req.actor) : service.stopTracking(d, req.actor));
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
    service.ring.poke(d.id); // a phone that's listening hears at once that it was removed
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

  // ---------- projects ----------
  const projectOr404 = async (id) => {
    const p = /^\d{1,9}$/.test(id) ? await store.getProject(Number(id)) : null;
    if (!p) throw new UserError('Project not found.');
    return p;
  };
  router.post('/projects', async (req, res) => {
    const name = limited(req.body?.name, 'Name', MAX.project);
    if (!name) throw new UserError('Name is required.');
    if (await store.findProjectByName(name)) throw new UserError(`There is already a project \u201c${name}\u201d.`);
    const project = await store.addProject(name);
    await store.logEvent({ action: 'project', actor: req.actor, detail: `added \u201c${name}\u201d` });
    service.changed();
    res.json({ project });
  });
  router.patch('/projects/:id', async (req, res) => {
    const before = await projectOr404(req.params.id);
    const b = req.body || {};
    const name = limited(b.name, 'Name', MAX.project, before.name);
    if (b.name !== undefined && !name) throw new UserError('Name cannot be empty.');
    const same = name && await store.findProjectByName(name);
    if (same && same.id !== before.id) throw new UserError(`There is already a project \u201c${same.name}\u201d.`);
    const archived = typeof b.archived === 'boolean' ? b.archived : undefined;
    await store.updateProject(before.id, { name, archived });
    if (Array.isArray(b.members)) await store.setProjectMembers(before.id, b.members.map(String));
    const detail = [name && name !== before.name && `renamed \u201c${before.name}\u201d to \u201c${name}\u201d`,
      archived !== undefined && archived !== before.archived && `${archived ? 'archived' : 'brought back'} \u201c${name || before.name}\u201d`,
      Array.isArray(b.members) && `changed who works on \u201c${name || before.name}\u201d`].filter(Boolean).join(', ');
    if (detail) await store.logEvent({ action: 'project', actor: req.actor, detail });
    service.changed();
    res.json({ project: await store.getProject(before.id) });
  });
  router.get('/projects/:id/history', async (req, res) =>
    res.json({ sessions: await store.listSessions({ projectId: (await projectOr404(req.params.id)).id, limit: 200 }) }));

  // ---------- accounts ----------
  router.post('/logout', async (req, res) => {
    if (req.user.tokenHash) await store.endLogin(req.user.tokenHash);
    res.json({ ok: true });
  });

  const newPassword = async (value) => {
    if (typeof value !== 'string' || value.length < MIN_PASSWORD) throw new UserError(`The password needs at least ${MIN_PASSWORD} characters.`);
    if (value.length > MAX.password) throw new UserError('That password is too long.');
    return hashPassword(value);
  };

  router.post('/me/password', async (req, res) => {
    if (req.user.id == null) throw new UserError('The shared password is set on the server (DASHBOARD_PASSWORD).');
    if (limiter.blocked(req.ip)) return res.status(429).json({ error: TOO_MANY });
    const account = await store.getAccount(req.user.id);
    const check = await auth.checks(account, String(req.body?.current ?? '').slice(0, MAX.password));
    if (!check) { limiter.failed(req.ip); throw new UserError('Your current password is wrong.'); }
    await store.updateAccount(account.id, { hash: await newPassword(req.body?.password) });
    await store.endLogins(account.id, req.user.tokenHash);
    await store.logEvent({ action: 'account', actor: req.actor, detail: 'changed their password' });
    res.json({ ok: true });
  });

  router.get('/settings', async (req, res) => res.json({ accounts: await store.listAccounts(), enrollKey: await enrollKey.status() }));

  router.post('/accounts', async (req, res) => {
    const b = req.body || {};
    const username = str(b.username, 100)?.toLowerCase();
    if (!/^[a-z0-9][a-z0-9._-]{1,39}$/.test(username ?? '')) throw new UserError('Usernames are 2 to 40 letters, numbers, dots, dashes or underscores.');
    const name = personName(b.name);
    if (!name) throw new UserError('Name is required.');
    if (!ROLES.has(b.role)) throw new UserError('Pick a role.');
    const first = !(await auth.accountsExist());
    if (first && b.role !== 'admin') throw new UserError('The first account has to be an admin.');
    const account = await store.addAccount({ username, name, hash: await newPassword(b.password), role: b.role });
    if (!account) throw new UserError(`\u201c${username}\u201d is taken.`);
    if (first) await store.endLogins(null); // from now on everyone signs in as themselves
    await store.logEvent({ action: 'account', actor: req.actor, detail: `added ${name} (${b.role})` });
    res.json({ account, first });
  });

  router.patch('/accounts/:id', async (req, res) => {
    const before = /^\d{1,9}$/.test(req.params.id) ? await store.getAccount(Number(req.params.id)) : null;
    if (!before) throw new UserError('Account not found.');
    const b = req.body || {};
    if (b.role !== undefined && !ROLES.has(b.role)) throw new UserError('Pick a role.');
    const active = typeof b.active === 'boolean' ? b.active : undefined;
    const staysAdmin = (b.role ?? before.role) === 'admin' && (active ?? before.active);
    if (before.role === 'admin' && before.active && !staysAdmin
      && !(await store.listAccounts()).some((a) => a.id !== before.id && a.active && a.role === 'admin')) {
      throw new UserError('This is the only admin. Make someone else an admin first.');
    }
    const hash = b.password !== undefined ? await newPassword(b.password) : undefined;
    await store.updateAccount(before.id, { name: personName(b.name, 'Name', before.name) || undefined, role: b.role, active, hash });
    if (hash || active === false) await store.endLogins(before.id, before.id === req.user.id ? req.user.tokenHash : '');
    const detail = [b.role && b.role !== before.role && `made ${before.name} ${b.role === 'admin' ? 'an admin' : 'a developer'}`,
      active === false && before.active && `turned off ${before.name}`, active === true && !before.active && `turned on ${before.name}`,
      hash && `set a new password for ${before.name}`].filter(Boolean).join(', ');
    if (detail) await store.logEvent({ action: 'account', actor: req.actor, detail });
    res.json({ ok: true });
  });

  // ---------- enrollment key ----------
  router.post('/enroll-key', async (req, res) => {
    const off = req.body?.on === false;
    const key = off ? await enrollKey.turnOff() : await enrollKey.rotate();
    await store.logEvent({ action: 'account', actor: req.actor, detail: off ? 'turned off adding phones' : 'made a new enrollment key' });
    res.set('Cache-Control', 'no-store').json({ key: off ? null : key });
  });

  router.use((err, req, res, _next) => {
    if (err instanceof UserError) return res.status(400).json({ error: err.message });
    if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON.' });
    console.error('[dashboard]', err);
    res.status(500).json({ error: 'Server error.' });
  });

  return router;
}
