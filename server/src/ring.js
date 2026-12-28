// "Ring phone": makes a phone sound an alarm so it can be found, also while it's locked.
// iPhones and iPads can't do what follows; they are woken by push (ios-push.js).
//
// An Android phone keeps one request open (GET /api/commands). It says what it last heard, and gets an answer as
// soon as that's no longer right, or after a few minutes. So nothing is lost if a connection drops: the
// phone just asks again. The open requests are only in memory; what should happen is in the database.
import crypto from 'node:crypto';

const WAIT_MS = 30 * 60 * 1000;  // not reached by then: forget it, so it doesn't suddenly ring at night
const RING_MS = 3 * 60 * 1000;   // the phone stops by itself after 2 minutes; this is for when it can't say so
const ONLINE_MS = 15 * 1000;     // between two requests it's still online
const ANSWER_MS = 10 * 1000;     // no answer to a ring by then: it's gone, even if its connection still looks open

export const PHONE_STATES = new Set(['ringing', 'found', 'timeout']);

export function createRing({ store, clock = () => new Date() }) {
  const waiting = new Map(); // device id -> Set of functions that end an open request
  const heard = new Map();   // device id -> when its last request ended

  /** waiting | ringing | found | timeout | stopped | expired, or null if it was never rung. */
  function status(d) {
    if (!d.ring_id) return null;
    const age = clock() - new Date(d.ring_at);
    if (d.ring_status === 'waiting' && age > WAIT_MS) return 'expired';
    if (d.ring_status === 'ringing' && age > RING_MS) return 'timeout';
    return d.ring_status;
  }
  const active = (d) => ['waiting', 'ringing'].includes(status(d));

  const ring = {
    status,
    commands: (d) => ({ ring: active(d) ? d.ring_id : null, wifiOffAfterReturn: d.wifi_off === true }),
    /** Is the phone listening right now? */
    online: (id) => waiting.has(id) || clock() - (heard.get(id) ?? 0) < ONLINE_MS,
    view: (d) => (d.tracked
      ? { supported: d.ring_ready === true, status: status(d), at: d.ring_at,
          online: ring.online(d.id) && !(status(d) === 'waiting' && clock() - new Date(d.ring_at) > ANSWER_MS) } : null),

    /** Something changed for this phone: answer its open request. */
    poke(id) { for (const end of [...(waiting.get(id) ?? [])]) end(); },

    /** Resolves when poked, after [ms], or when the phone hangs up ([res] closes). */
    wait: (id, ms, res) => new Promise((resolve) => {
      const set = waiting.get(id) ?? new Set();
      const end = () => {
        clearTimeout(timer);
        res?.off('close', end);
        set.delete(end);
        if (!set.size && waiting.get(id) === set) waiting.delete(id);
        heard.set(id, clock());
        resolve();
      };
      const timer = setTimeout(end, ms);
      res?.on('close', end);
      set.add(end);
      waiting.set(id, set);
    }),

    async start(id) {
      await store.setRing(id, { ringId: crypto.randomUUID(), status: 'waiting', at: clock() });
      ring.poke(id);
    },

    async stop(id) {
      const d = await store.getDevice(id);
      if (active(d)) await store.setRingStatus(id, d.ring_id, 'stopped', new Date(d.ring_at));
      ring.poke(id);
    },

    /** The phone says how it's going. False if that's old news (another ring, or already over). */
    async report(id, ringId, state) {
      const d = await store.getDevice(id);
      if (d.ring_id !== ringId || !active(d)) return false;
      // The ringing time starts when it starts ringing, not when someone clicked.
      await store.setRingStatus(id, ringId, state, state === 'ringing' && d.ring_status !== 'ringing' ? clock() : new Date(d.ring_at));
      return d.ring_status !== state;
    },
  };
  return ring;
}
