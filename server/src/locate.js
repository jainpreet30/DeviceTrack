// Location tracking: the phone sends where it is, about every 15 minutes, from when an admin asks until an admin
// stops it. Who asked, and when it started and stopped, is in the activity log; only the last place is kept.
// The phone hears about it the same way as a ring (ring.js, ios-push.js).
//
// There is one session per phone, and it lives in the database: a phone that's offline, or restarts, hears it when it
// connects again, however long that takes. While it's on, an Android phone keeps its Wi-Fi on. Asking again during a
// session gets a fresh place: the phone sees a new id. A phone that can't tell (location off, no signal) keeps trying.
//
// loc_status: waiting (on, no place yet) | active (on) | done (stopped, a place was sent) | failed (stopped, it couldn't) | null
import crypto from 'node:crypto';
import { compareVersions } from './info.js';

const ANSWERS = new Set(['done', 'off', 'denied', 'failed']);
export const TRACKS_FROM = '1.1'; // app versions before this answer once per question
export const LOCATE_PROBLEMS = { off: 'location is switched off on it', denied: 'the app isn’t allowed to use location all the time', failed: 'it can’t work out where it is' };
const number = (v, max) => (typeof v === 'number' && Math.abs(v) <= max ? v : null);

export function createLocate({ store, clock = () => new Date() }) {
  const isOn = (d) => ['waiting', 'active'].includes(d.loc_status);
  const status = (d) => (isOn(d) ? (d.loc_problem ? 'failed' : d.loc_status === 'active' ? 'active' : 'pending')
    : d.loc_status === 'done' ? 'completed' : d.loc_status === 'failed' ? 'failed' : null);

  return {
    isOn,
    commands: (d) => ({ locate: isOn(d) ? d.loc_id : null }),

    view: (d) => (d.tracked ? {
      supported: d.loc_ready === true,
      repeats: compareVersions(d.app_version, TRACKS_FROM) >= 0,
      on: isOn(d),
      status: status(d), // pending | active | failed | completed | null
      problem: d.loc_problem, // why the last try had no place: off | denied | failed
      triedAt: d.loc_tried_at,
      askedAt: d.loc_asked_at,
      askedBy: d.loc_by,
      startedAt: d.loc_started_at, // the phone's first answer
      endedAt: isOn(d) ? null : d.loc_ended_at,
      place: d.loc_at ? { lat: d.loc_lat, lng: d.loc_lng, accuracy: d.loc_accuracy, at: d.loc_at } : null,
      wifi: d.loc_bssid ? { bssid: d.loc_bssid, ssid: d.loc_ssid, name: d.loc_point, at: d.loc_wifi_at } : null,
    } : null),

    /** Starts a session, or asks for a fresh place in the one that's on. True if it's a new one. */
    async start(d, by) {
      const locId = crypto.randomUUID();
      if (isOn(d)) { await store.askLocationAgain(d.id, locId); return false; }
      await store.askLocation(d.id, { locId, by, at: clock() });
      return true;
    },

    /** False if it wasn't on. */
    async stop(d) {
      if (!isOn(d)) return false;
      await store.endLocation(d.id, { status: d.loc_status === 'active' ? 'done' : d.loc_problem ? 'failed' : null, at: clock() });
      return true;
    },

    /**
     * The phone's answer. False if it's for something older, null if it makes no sense. Otherwise what's new:
     * started (its first answer in this session), and trouble (a problem the admins haven't heard of yet).
     */
    async answer(d, body = {}) {
      if (!ANSWERS.has(body.status)) return null;
      if (d.loc_id !== body.id || !isOn(d)) return false;
      // Measured on the phone, maybe a while before it could send it. Its clock may be off: never in the future.
      const time = (v) => new Date(Math.min(number(v, 8e15) ?? Infinity, clock().getTime()));
      const lat = number(body.lat, 90), lng = number(body.lng, 180);
      let place = ['done', 'failed'].includes(body.status) && lat !== null && lng !== null
        ? { lat, lng, accuracy: number(body.accuracy, 1e6), at: time(body.at) } : null;
      if (body.status === 'done' && !place) return null;
      // Sent twice, or only an older place it remembers: no news.
      if (place && d.loc_at && place.at <= new Date(d.loc_at)) place = null;
      const bssid = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(body.bssid) ? body.bssid.toLowerCase() : null;
      const wifi = bssid ? { bssid, ssid: typeof body.ssid === 'string' ? body.ssid.slice(0, 64) : null, at: time(body.wifiAt) } : null;

      const problem = body.status === 'done' ? null : body.status;
      const noted = (d.loc_noted ?? '').split(' ').filter(Boolean);
      // One try without a signal is normal; twice in a row isn't. Each problem is told once per session.
      const trouble = problem && !noted.includes(problem) && (problem !== 'failed' || d.loc_problem === 'failed') ? problem : null;
      await store.saveLocation(d.id, { status: problem ? d.loc_status : 'active', problem, place, wifi, at: clock(),
        noted: trouble ? [...noted, trouble].join(' ') : d.loc_noted });
      return { started: !d.loc_started_at, trouble };
    },
  };
}
