// Business rules shared by the phone API, the chat bot and the background rules.
import { officeForIp, officeName } from './offices.js';
import { nullMdm } from './mdm.js';
import { createRing } from './ring.js';
import { LOCATE_PROBLEMS, createLocate } from './locate.js';
import { createWifi } from './wifi.js';
import { MAX, limited } from './limits.js';
import { createIosPush } from './ios-push.js';
import { deviceLabel, locationText, slackDialect } from './format.js';

export class UserError extends Error {}

/**
 * The chat platform, as seen by the service:
 *   log(text)                  post to the activity channel
 *   dm(userId, text, buttons?) direct message; buttons = [{ label, action, value, style? }]
 *   push(device, {title,body}) iOS push notification
 *   changed()                  something changed (Mattermost refreshes its live dashboard post)
 */
export const nullNotifier = { log: async () => {}, dm: async () => {}, push: async () => false, changed: async () => {} };

export function createService({ store, notifier = nullNotifier, mdm = nullMdm, offices = [], rules = {}, fmt = slackDialect, clock = () => new Date(), phonesAddProjects = true, pushReady = false, ringEveryMs }) {
  const r = { autoReturnHours: 2, remindAfterHours: 48, missingDays: 3, offlineAfterMinutes: 45, wifiOffAfterMinutes: 0, pushCooldownMinutes: 60, ...rules };
  const n = { ...nullNotifier, ...notifier };
  const b = fmt.b;

  // Notifications must never break a check-in, so failures are logged and swallowed.
  const safe = (p) => Promise.resolve(p).catch((e) => console.error('[notify]', e?.message || e));
  const changed = () => safe(n.changed());
  // The activity log is best-effort too.
  const record = (event, now) => safe(store.logEvent(event, now));
  const VIA = { app: 'phone', chat: 'chat', handover: 'chat (handover)', rule: 'rule' };

  /**
   * A phone that was offline sends its check-outs and returns later, saying how long ago each happened.
   * Never earlier than what's already recorded for the phone, so its history stays in order.
   */
  const LATE_MS = 60 * 1000;
  async function happenedAt(deviceId, agoMs) {
    const now = clock();
    if (!(agoMs > LATE_MS)) return { at: now, late: false, said: now };
    const last = await store.lastSessionChange(deviceId);
    const said = new Date(now - Math.min(agoMs, 30 * 24 * 3600 * 1000));
    const at = new Date(Math.max(said, last ? new Date(last).getTime() : 0));
    return { at, late: true, said };
  }

  /**
   * Something done on an offline phone never undoes a newer check-out made elsewhere (dashboard, chat).
   * The phone's own check-ins arrive in order, so those are never in the way of each other.
   */
  function outdated(device, { late, said }) {
    return late && device.holder_id && device.held_via !== 'app' && new Date(device.held_since) > said;
  }

  /** project: undefined = nothing said, null = none, or { id } | { name }. A project that's gone never stops a check-in. */
  async function findProject(project, { mayAdd, actor }) {
    if (!project) return null;
    if (project.id) return /^\d{1,9}$/.test(project.id) ? store.getProject(Number(project.id)) : null;
    // Too long (from an older app) is cut, not refused. By whole characters: half an emoji can't be saved.
    const full = String(project.name ?? '').trim().replace(/\s+/g, ' ');
    const name = [...full].slice(0, MAX.project).join('').trim();
    if (!name) return null;
    const known = await store.findProjectByName(full) ?? await store.findProjectByName(name);
    if (known || !mayAdd) return known;
    const added = await store.addProject(name);
    await record({ action: 'project', actor, detail: `added \u201c${added.name}\u201d` });
    return added;
  }
  const LATE_NOTE = 'saved offline, sent later';

  // Like notifications, the MDM must never hold up or break a check-in. What fails is tried again by the rules.
  const lock = (p) => { p.catch((e) => console.error('[mdm]', e?.message || e)); };

  const ring = createRing({ store, clock });
  const locate = createLocate({ store, clock });
  const wifi = createWifi({ store, clock });
  const ios = createIosPush({ store, ring, locate, push: n.push, ready: pushReady, record, clock, everyMs: ringEveryMs });

  const service = {
    fmt,
    mdm,
    ring,
    locate,
    wifi,
    ios,
    /** What the dashboard wants a phone to do now. Part of every answer to it. */
    commands: (d) => ({ ...ring.commands(d), ...locate.commands(d), ...wifi.commands(d) }),

    /** An admin wants to know where a phone is, from now until [stopTracking]. Asking again gets a fresh place. */
    async track(d, actor) {
      const fresh = await locate.start(d, actor);
      // It has to stay reachable: takes back a switch-off that's still under way.
      if (['waiting', 'accepted'].includes(d.wifi_cmd_status) && !d.wifi_cmd_on) await store.setWifiStatus(d.id, d.wifi_cmd_id, null, clock());
      await record({ action: 'location', device: d, actor, detail: fresh ? 'asked where it is: tracking until stopped' : 'asked for a fresh location' });
      ring.poke(d.id);
      ios.locate(d.id).catch((e) => console.error('[push]', e?.message || e)); // Apple may take a while
    },

    async stopTracking(d, actor) {
      if (!await locate.stop(d)) return;
      await record({ action: 'location', device: d, actor, detail: d.loc_started_at ? 'stopped location tracking' : 'cancelled the location request' });
      ring.poke(d.id);
      ios.locateEnded(d.id).catch((e) => console.error('[push]', e?.message || e));
    },

    /** Where the phone says it is, or why it can't tell. False or null as in locate.js. */
    async located(d, body) {
      const news = await locate.answer(d, body);
      if (!news) return news;
      if (news.started) await record({ action: 'location', device: d, actor: 'phone', detail: 'location tracking started on the phone' });
      if (news.started && body.switchedOn === true) {
        await record({ action: 'location', device: d, actor: 'phone', detail: 'location was off: it is switched on for each answer, then off again' });
      }
      if (news.trouble) {
        await record({ action: 'location', device: d, actor: 'phone', detail: `can\u2019t send its location: ${LOCATE_PROBLEMS[news.trouble]}` });
        safe(n.log(`\u26a0\ufe0f ${b(deviceLabel(d))} is being looked for, but can\u2019t send its location: ${LOCATE_PROBLEMS[news.trouble]}. It keeps trying.`));
      }
      return news;
    },

    /** Public view of a device for the phone apps. */
    async state(deviceId) {
      const d = await store.getDevice(deviceId);
      return {
        device: { id: d.id, name: d.name, platform: d.platform },
        holder: d.holder_id ? { id: d.holder_id, name: d.holder_name, since: d.held_since,
          project: d.project_id ? { id: String(d.project_id), name: d.project_name } : null } : null,
        office: d.office ? { id: d.office, name: officeName(offices, d.office) } : null,
        lastHolderId: await store.lastHolderId(deviceId), // preselected at the next check-in
        users: await store.listActiveUsers(),
        offices: offices.map((o) => ({ id: o.id, name: o.name })), // picked from at check-in and return
        projects: await store.listActiveProjects(), // optional at check-in
        canAddProjects: phonesAddProjects,
        autoReturnHours: r.autoReturnHours, // the phone returns itself after this long without use
        wifiOffMinutes: r.wifiOffAfterMinutes, // where Wi-Fi goes off after a return: this long after it
        lockWhenFree: mdm.enabled && mdm.lockWhenFree(d), // iPhone/iPad: lock to DeviceTrack while nobody has it
        ...service.commands(d),
        serverTime: clock(),
      };
    },

    /**
     * Called on every request from a phone: records where it is (from its public IP)
     * and anything it reported. Returns the refreshed device.
     */
    async report(device, ip, { battery, charging, unlock = false, trigger } = {}) {
      const now = clock();
      const office = officeForIp(ip, offices)?.id ?? null;
      await store.touchDevice(device.id, { office, ip, battery, charging, unlock }, now);

      if (office && device.last_office && office !== device.last_office) {
        record({ action: 'moved', device, actor: 'phone', userName: device.holder_name ?? null,
          detail: `${officeName(offices, device.last_office)} → ${officeName(offices, office)}` }, now);
        safe(n.log(`📍 ${b(deviceLabel(device))} moved from ${officeName(offices, device.last_office)} to ${officeName(offices, office)}`));
      }

      const fresh = await store.getDevice(device.id);
      if (fresh.office !== device.office || device.missing_notified) changed();

      // iOS can't open the app on unlock. When a Shortcuts automation reports the phone is
      // in use (e.g. it joined office Wi-Fi) and nobody is checked in, ask by push notification.
      if (fresh.platform === 'ios' && trigger === 'automation' && !fresh.holder_id && fresh.push_token) {
        const last = fresh.last_push_at ? new Date(fresh.last_push_at) : null;
        if (!last || now - last > r.pushCooldownMinutes * 60 * 1000) {
          await store.markPushed(fresh.id, now);
          safe(n.push(fresh, {
            title: `Who's using this ${/^ipad/i.test(fresh.model ?? '') ? 'iPad' : 'iPhone'}?`,
            body: `${fresh.name} isn't checked out. Tap to check in.`,
          }));
        }
      }
      return fresh;
    },

    /** `office` is where they say they are. It's remembered for their next check-in. */
    async checkout(deviceId, userId, via, { actor, office = null, agoMs = 0, project } = {}) {
      const time = await happenedAt(deviceId, agoMs);
      const { at: now, late } = time;
      const device = await store.getDevice(deviceId);
      if (!device) throw new UserError('Device not found.');
      const user = await store.getUser(userId);
      if (!user) throw new UserError('Unknown developer.');
      if (!user.active) throw new UserError(`${user.name} is no longer an active developer.`);
      if (device.maintenance) throw new UserError(`${device.name} is in maintenance and can't be checked out.`);
      if (office && !offices.some((o) => o.id === office)) throw new UserError('Unknown office.');
      if (device.lost_at && via !== 'app') throw new UserError(`${device.name} is marked as lost. Mark it as found first.`);
      const by = actor || VIA[via] || via;
      if (outdated(device, time)) {
        record({ action: 'conflict', device, userName: user.name, actor: by, detail: `checked in offline, but ${device.holder_name} got it later, so that stays` });
        return { device, already: false, previous: null, outdated: true };
      }
      const chosen = await findProject(project, { mayAdd: via === 'app' ? phonesAddProjects : true, actor: by });
      if (chosen) await store.setUserProject(userId, chosen.id);
      if (device.holder_id === userId) {
        if (project !== undefined && (chosen?.id ?? null) !== device.project_id) await store.setSessionProject(deviceId, chosen?.id ?? null);
        return { device: await store.getDevice(deviceId), already: true, previous: null };
      }

      const previous = device.holder_id ? { id: device.holder_id, name: device.holder_name, handle: device.holder_handle } : null;
      if (previous) await store.endSession(deviceId, via === 'handover' ? 'handover' : 'taken', now);
      // If the phone is on an office's Wi-Fi, that is where it is, whatever was picked.
      const picked = officeForIp(device.last_ip, offices) ? null : office;
      await store.startSession(deviceId, userId, picked ?? device.office ?? device.last_office, now, { projectId: chosen?.id ?? null, via });
      if (picked) await store.setPickedOffice(deviceId, picked);
      if (via !== 'app') ring.poke(deviceId); // the phone hears at once who has it
      if (office) await store.setUserOffice(userId, office);
      // Someone unlocked it and gave their name, so it isn't lost any more. Unless that was before it got lost.
      if (device.lost_at && now > new Date(device.lost_at)) {
        await store.setLost(deviceId, null);
        record({ action: 'lost', device, userName: user.name, actor: by, detail: `found: ${user.name} checked it in` });
        safe(n.log(`🎉 ${b(deviceLabel(device))} was marked as lost, and ${b(user.name)} just checked it in`));
      }
      const fresh = await store.getDevice(deviceId);
      lock(mdm.checkedOut(deviceId));

      const from = previous ? ` (from ${previous.name})` : '';
      record({ action: 'checkout', device: fresh, userName: user.name, actor: by,
        detail: [previous && `taken from ${previous.name}`, locationText(fresh, offices), chosen && `project ${chosen.name}`, late && LATE_NOTE].filter(Boolean).join(' · ') }, now);
      safe(n.log(`📱 ${b(deviceLabel(fresh))} → ${b(user.name)}${from} · ${locationText(fresh, offices)} · via ${via}`));
      if (previous && via !== 'handover') {
        safe(n.dm(previous.id, `ℹ️ ${b(deviceLabel(fresh))} is now checked out to ${b(user.name)} (${via}), so it's no longer under your name.`));
      }
      changed();
      return { device: fresh, already: false, previous };
    },

    /** The holder works on something else now. `userId`: who the phone thinks has it. */
    async setProject(deviceId, project, { userId = null, name = null, actor = VIA.app, mayAdd = phonesAddProjects } = {}) {
      const device = await store.getDevice(deviceId);
      if (!device.holder_id) return device;
      if (userId ? userId !== device.holder_id : name && name.toLowerCase() !== device.holder_name.toLowerCase()) return device;
      const chosen = await findProject(project, { mayAdd, actor });
      if ((chosen?.id ?? null) === device.project_id) return device;
      await store.setSessionProject(deviceId, chosen?.id ?? null);
      if (chosen) await store.setUserProject(device.holder_id, chosen.id);
      record({ action: 'project', device, userName: device.holder_name, actor, detail: chosen ? `now used for ${chosen.name}` : 'no project any more' });
      changed();
      return store.getDevice(deviceId);
    },

    /** Marked lost on the dashboard, or found again. Whoever had it stays on record. */
    async setLost(deviceId, on, actor) {
      const device = await store.getDevice(deviceId);
      if (!!device.lost_at === on) return device;
      await store.setLost(deviceId, on ? clock() : null);
      record({ action: 'lost', device, userName: device.holder_name ?? null, actor, detail: on ? 'marked as lost' : 'found again' });
      safe(n.log(on ? `🔎 ${b(deviceLabel(device))} is marked as lost (${device.holder_id ? `last with ${b(device.holder_name)}` : 'not checked out'}, ${locationText(device, offices)})`
        : `🎉 ${b(deviceLabel(device))} was found again`));
      changed();
      return store.getDevice(deviceId);
    },

    /** End the current check-out. `byUserId` is who asked (null for the phone or a rule). */
    async giveBack(deviceId, { reason, byUserId = null, via, actor, office = null, agoMs = 0, expect = null }) {
      const time = await happenedAt(deviceId, agoMs);
      const { at: now, late } = time;
      const device = await store.getDevice(deviceId);
      if (!device) throw new UserError('Device not found.');
      if (reason !== 'idle' && outdated(device, time)) {
        record({ action: 'conflict', device, userName: device.holder_name, actor: actor || VIA[via] || via, detail: `returned offline before ${device.holder_name} got it, so they keep it` });
        return { device, ended: null, outdated: true };
      }
      if (expect && device.holder_id) {
        // Sent late, or from an old picture of who has it: someone took the phone since, so leave them be.
        const same = expect.id ? expect.id === device.holder_id : expect.name.toLowerCase() === device.holder_name.toLowerCase();
        if (!same || new Date(device.held_since) > new Date(clock() - agoMs)) return { device, ended: null };
      }
      if (office && !offices.some((o) => o.id === office)) throw new UserError('Unknown office.');
      if (!device.holder_id) {
        if (office) await store.setPickedOffice(deviceId, office);
        return { device: office ? await store.getDevice(deviceId) : device, ended: null };
      }
      const ended = await store.endSession(deviceId, reason, now);
      if (via !== 'app') ring.poke(deviceId); // the phone hears at once that it's free
      if (office) await store.setPickedOffice(deviceId, office);
      const fresh = await store.getDevice(deviceId);
      if (!fresh.maintenance) lock(mdm.returned(deviceId, { onPhone: via === 'app' }));
      const where = locationText(fresh, offices);
      const label = b(deviceLabel(fresh));
      let by = null;
      if (byUserId && byUserId !== device.holder_id) by = await store.getUser(byUserId);
      const auto = reason === 'auto' || reason === 'idle';
      const why = reason === 'idle' ? `not used for ${r.autoReturnHours}h` : `charging at ${where}, not unlocked for ${r.autoReturnHours}h`;
      record({ action: auto ? 'auto_return' : 'return', device: fresh, userName: device.holder_name,
        actor: actor || (by ? by.name : VIA[via] || via),
        detail: [auto ? why : where, late && LATE_NOTE].filter(Boolean).join(' · ') }, now);

      if (auto) {
        safe(n.log(`↩️ ${label} auto-returned from ${b(device.holder_name)} · ${why}`));
        safe(n.dm(device.holder_id, `↩️ ${label} was marked as returned: ${why}. If you still have it, run \`/device take #${fresh.id}\`.`));
      } else {
        safe(n.log(`↩️ ${label} returned by ${b(device.holder_name)} · ${where} · via ${via}`));
        if (byUserId && byUserId !== device.holder_id) {
          safe(n.dm(device.holder_id, `ℹ️ ${label} was marked as returned by ${by ? fmt.mention(by) : 'someone else'}.`));
        }
      }
      changed();
      return { device: fresh, ended };
    },

    enrolled(device) {
      safe(n.log(`➕ ${b(deviceLabel(device))} was added to DeviceTrack`));
      changed();
    },

    /** Something changed outside the service (rename, remove, new device). */
    changed,

    /** Background rules: auto-return, long-hold reminders, missing devices. Runs every few minutes. */
    async runRules() {
      const now = clock();
      const done = { autoReturned: [], reminded: [], missing: [] };

      const unused = r.autoReturnHours > 0 ? await store.autoReturnCandidates(now, r.autoReturnHours) : [];
      for (const { id, platform } of unused) {
        await service.giveBack(id, { reason: platform === 'ios' ? 'idle' : 'auto', via: 'rule' });
        done.autoReturned.push(id);
      }

      for (const { id } of await store.reminderCandidates(now, r.remindAfterHours)) {
        const d = await store.getDevice(id);
        await store.markReminded(d.session_id, now);
        safe(n.dm(d.holder_id, `⏰ You've had ${b(deviceLabel(d))} since ${fmt.date(d.held_since, now)}. Still using it?`, reminderButtons(d)));
        done.reminded.push(id);
      }

      for (const { id } of await store.offlineCandidates(now, r.offlineAfterMinutes, IOS_OFFLINE_MINUTES)) {
        const d = await store.getDevice(id);
        await store.markOffline(id);
        record({ action: 'offline', device: d, userName: d.holder_name ?? null, actor: 'rule', detail: 'stopped reporting' }, now);
      }
      await store.forgetOldActions(now);
      await store.forgetOldLogins(now);

      for (const { id } of await store.missingCandidates(now, r.missingDays)) {
        const d = await store.getDevice(id);
        await store.markMissingNotified(id);
        const who = d.holder_id ? `last with ${b(d.holder_name)}` : 'not checked out';
        safe(n.log(`⚠️ ${b(deviceLabel(d))} hasn't reported in ${r.missingDays} days (${who}, ${locationText(d, offices)}). Is the app still installed?`));
        done.missing.push(id);
      }
      if (done.missing.length) changed();
      await mdm.reconcile().catch((e) => console.error('[mdm]', e?.message || e));
      return done;
    },
  };
  return service;
}

/** An iPhone only reports when it's used, or when iOS lets the app run. */
export const IOS_OFFLINE_MINUTES = 24 * 60;

export const reminderButtons = (d) => [
  { label: 'Still using it', action: 'dt_keep', value: String(d.id) },
  { label: 'Mark returned', action: 'dt_return', value: String(d.id), style: 'primary' },
];

export const handoverButtons = (d, requesterId) => [
  { label: 'Hand it over', action: 'dt_handover', value: `${d.id}:${requesterId}`, style: 'primary' },
  { label: 'Still need it', action: 'dt_decline', value: `${d.id}:${requesterId}` },
];
