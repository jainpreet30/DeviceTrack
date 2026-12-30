// Ring phone and Get location on iPhone and iPad. iOS doesn't let an app keep a connection open, so Apple's push
// service wakes it; it then asks what to do (GET /api/commands) like an Android phone does. A push can come late or
// not at all (Apple decides), so a ring is repeated for two minutes, and while a phone is tracked it's asked every 20 minutes.
import { setTimeout as sleep } from 'node:timers/promises';

const RINGS = 5;                       // the sound is about 24 seconds
const NUDGE_MS = 20 * 60 * 1000;       // Apple holds back apps that are woken more often
const KEEP_S = 25 * 60;                // Apple delivers a ring this late to a phone that was offline

export function createIosPush({ store, ring, locate, push, ready, record, clock = () => new Date(), everyMs = 25_000 }) {
  const ringing = new Map(); // device id -> ring id being repeated
  const nudged = new Map();  // device id -> { id: location request, at }
  const errors = new Map();  // device id -> what Apple said last

  async function send(d, message) {
    try {
      const ok = await push(d, message);
      if (ok) errors.delete(d.id);
      return ok;
    } catch (e) {
      errors.set(d.id, String(e?.message || e).slice(0, 200));
      console.error('[push]', d.name, e?.message || e);
      return false;
    }
  }
  const kind = (d) => (/^ipad/i.test(d.model ?? '') ? 'iPad' : 'iPhone');
  const inS = (s) => Math.floor(clock().getTime() / 1000) + s;

  const ios = {
    /** Why the phone can't be reached by push, or null. */
    problem: (d) => (!ready ? 'no-key' : !d.push_token ? 'no-token' : errors.has(d.id) ? errors.get(d.id) : null),

    /** Sounds the alert again and again until it's found or stopped, or two minutes have passed. */
    async ring(id) {
      const first = await store.getDevice(id);
      const ringId = first?.platform === 'ios' ? ring.commands(first).ring : null;
      if (!ringId || ringing.get(id) === ringId) return;
      ringing.set(id, ringId);
      try {
        for (let i = 0; i < RINGS; i++) {
          const d = await store.getDevice(id);
          if (!d || ring.commands(d).ring !== ringId) return;
          await send(d, {
            title: `Someone is looking for this ${kind(d)}`, body: `${d.name}. Tap “Found it” to stop the sound.`,
            category: 'RING', sound: 'ring.wav', urgent: true, wake: true, collapseId: 'ring', expires: inS(KEEP_S), data: { ring: ringId },
          });
          await sleep(everyMs, undefined, { ref: false });
        }
        // It rang, and nobody said they found it.
        const d = await store.getDevice(id);
        if (d && d.ring_status === 'ringing' && await ring.report(id, ringId, 'timeout')) {
          await record({ action: 'ring', device: d, actor: 'phone', detail: 'rang, but nobody stopped it' });
        }
      } finally {
        if (ringing.get(id) === ringId) ringing.delete(id);
      }
    },

    /** Stopped on the dashboard: takes the alert away again. */
    async hush(id) {
      const d = await store.getDevice(id);
      if (d?.platform === 'ios') await send(d, { wake: true, collapseId: 'hush', expires: 0, data: { hush: true } });
    },

    /** Wakes the phone to say where it is. */
    async locate(id) {
      const d = await store.getDevice(id);
      const locId = d?.platform === 'ios' ? locate.commands(d).locate : null;
      if (!locId) return;
      nudged.set(id, { id: locId, at: clock() });
      await send(d, { wake: true, collapseId: 'locate', expires: inS(24 * 3600), data: { locate: locId } });
    },

    /** Tracking was stopped: the phone may stop watching for moves. If this doesn't arrive it hears so the next time it asks. */
    async locateEnded(id) {
      const d = await store.getDevice(id);
      nudged.delete(id);
      if (d?.platform === 'ios') await send(d, { wake: true, collapseId: 'locate', expires: inS(24 * 3600), data: { locate: '' } });
    },

    /** Call every few minutes: asks the ones being tracked again. */
    async nudge() {
      for (const d of await store.listDevices()) {
        const locId = d.platform === 'ios' ? locate.commands(d).locate : null;
        const last = nudged.get(d.id);
        if (locId && !(last?.id === locId && clock() - last.at < NUDGE_MS)) await ios.locate(d.id);
      }
    },
  };
  return ios;
}
