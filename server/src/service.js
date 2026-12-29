// Business rules shared by the phone API, the chat bot and the background rules.
import { officeForIp, officeName } from './offices.js';
import { nullMdm } from './mdm.js';
import { createRing } from './ring.js';
import { createLocate } from './locate.js';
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

export function createService({ store, notifier = nullNotifier, mdm = nullMdm, offices = [], rules = {}, fmt = slackDialect, clock = () => new Date(), pushReady = false, ringEveryMs }) {
  const r = { autoReturnHours: 2, remindAfterHours: 48, missingDays: 3, pushCooldownMinutes: 60, ...rules };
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
    if (!(agoMs > LATE_MS)) return { at: now, late: false };
    const last = await store.lastSessionChange(deviceId);
    const at = new Date(Math.max(now - Math.min(agoMs, 30 * 24 * 3600 * 1000), last ? new Date(last).getTime() : 0));
    return { at, late: true };
  }
  const LATE_NOTE = 'saved offline, sent later';

  // Like notifications, the MDM must never hold up or break a check-in. What fails is tried again by the rules.
  const lock = (p) => { p.catch((e) => console.error('[mdm]', e?.message || e)); };

  const ring = createRing({ store, clock });
  const locate = createLocate({ store, clock });
  const ios = createIosPush({ store, ring, locate, push: n.push, ready: pushReady, record, clock, everyMs: ringEveryMs });

  const service = {
    fmt,
    mdm,
    ring,
    locate,
    ios,
    /** What the dashboard wants a phone to do now. Part of every answer to it. */
    commands: (d) => ({ ...ring.commands(d), ...locate.commands(d) }),

    /** Public view of a device for the phone apps. */
    async state(deviceId) {
      const d = await store.getDevice(deviceId);
      return {
        device: { id: d.id, name: d.name, platform: d.platform },
        holder: d.holder_id ? { id: d.holder_id, name: d.holder_name, since: d.held_since } : null,
        office: d.office ? { id: d.office, name: officeName(offices, d.office) } : null,
        lastHolderId: await store.lastHolderId(deviceId), // preselected at the next check-in
        users: await store.listActiveUsers(),
        offices: offices.map((o) => ({ id: o.id, name: o.name })), // picked from at check-in and return
        autoReturnHours: r.autoReturnHours, // the phone returns itself after this long without use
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
    async checkout(deviceId, userId, via, { actor, office = null, agoMs = 0 } = {}) {
      const { at: now, late } = await happenedAt(deviceId, agoMs);
      const device = await store.getDevice(deviceId);
      if (!device) throw new UserError('Device not found.');
      const user = await store.getUser(userId);
      if (!user) throw new UserError('Unknown developer.');
      if (!user.active) throw new UserError(`${user.name} is no longer an active developer.`);
      if (device.maintenance) throw new UserError(`${device.name} is in maintenance and can't be checked out.`);
      if (office && !offices.some((o) => o.id === office)) throw new UserError('Unknown office.');
      if (device.holder_id === userId) return { device, already: true, previous: null };

      const previous = device.holder_id ? { id: device.holder_id, name: device.holder_name, handle: device.holder_handle } : null;
      if (previous) await store.endSession(deviceId, via === 'handover' ? 'handover' : 'taken', now);
      // If the phone is on an office's Wi-Fi, that is where it is, whatever was picked.
      const picked = officeForIp(device.last_ip, offices) ? null : office;
      await store.startSession(deviceId, userId, picked ?? device.office ?? device.last_office, now);
      if (picked) await store.setPickedOffice(deviceId, picked);
      if (office) await store.setUserOffice(userId, office);
      const fresh = await store.getDevice(deviceId);
      lock(mdm.checkedOut(deviceId));

      const from = previous ? ` (from ${previous.name})` : '';
      record({ action: 'checkout', device: fresh, userName: user.name, actor: actor || VIA[via] || via,
        detail: [previous && `taken from ${previous.name}`, locationText(fresh, offices), late && LATE_NOTE].filter(Boolean).join(' · ') }, now);
      safe(n.log(`📱 ${b(deviceLabel(fresh))} → ${b(user.name)}${from} · ${locationText(fresh, offices)} · via ${via}`));
      if (previous && via !== 'handover') {
        safe(n.dm(previous.id, `ℹ️ ${b(deviceLabel(fresh))} is now checked out to ${b(user.name)} (${via}), so it's no longer under your name.`));
      }
      changed();
      return { device: fresh, already: false, previous };
    },

    /** End the current check-out. `byUserId` is who asked (null for the phone or a rule). */
    async giveBack(deviceId, { reason, byUserId = null, via, actor, office = null, agoMs = 0, expect = null }) {
      const { at: now, late } = await happenedAt(deviceId, agoMs);
      const device = await store.getDevice(deviceId);
      if (!device) throw new UserError('Device not found.');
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

export const reminderButtons = (d) => [
  { label: 'Still using it', action: 'dt_keep', value: String(d.id) },
  { label: 'Mark returned', action: 'dt_return', value: String(d.id), style: 'primary' },
];

export const handoverButtons = (d, requesterId) => [
  { label: 'Hand it over', action: 'dt_handover', value: `${d.id}:${requesterId}`, style: 'primary' },
  { label: 'Still need it', action: 'dt_decline', value: `${d.id}:${requesterId}` },
];
