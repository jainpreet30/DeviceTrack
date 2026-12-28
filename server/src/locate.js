// "Get location" on the dashboard: the phone measures where it is and sends it once. Only when someone asks, and
// who asked is in the activity log. It hears about it the same way as a ring (ring.js, ios-push.js).
//
// A request stays open until the phone has found itself or someone cancels it: an offline phone hears it when it
// connects, however long that takes, and a phone that can't tell yet (location off, no signal) keeps trying.
import crypto from 'node:crypto';

const ANSWERS = new Set(['done', 'off', 'denied', 'failed']);
const number = (v, max) => (typeof v === 'number' && Math.abs(v) <= max ? v : null);

export function createLocate({ store, clock = () => new Date() }) {
  return {
    commands: (d) => ({ locate: d.loc_status === 'waiting' ? d.loc_id : null }),

    view: (d) => (d.tracked ? {
      supported: d.loc_ready === true,
      status: d.loc_status, // waiting | done | null
      problem: d.loc_status === 'waiting' ? d.loc_problem : null, // why it has no place yet: off | denied | failed
      triedAt: d.loc_tried_at,
      askedAt: d.loc_asked_at,
      askedBy: d.loc_by,
      place: d.loc_at ? { lat: d.loc_lat, lng: d.loc_lng, accuracy: d.loc_accuracy, at: d.loc_at } : null,
      wifi: d.loc_bssid ? { bssid: d.loc_bssid, ssid: d.loc_ssid, name: d.loc_point, at: d.loc_wifi_at } : null,
    } : null),

    start: (id, by) => store.askLocation(id, { locId: crypto.randomUUID(), by, at: clock() }),
    stop: (id) => store.cancelLocation(id),

    /** The phone's answer. False if it's for an older request, null if it makes no sense. */
    async answer(d, body = {}) {
      if (!ANSWERS.has(body.status)) return null;
      if (d.loc_id !== body.id || d.loc_status !== 'waiting') return false;
      // Measured on the phone, maybe a while before it could send it. Its clock may be off: never in the future.
      const time = (v) => new Date(Math.min(number(v, 8e15) ?? Infinity, clock().getTime()));
      const lat = number(body.lat, 90), lng = number(body.lng, 180);
      let place = ['done', 'failed'].includes(body.status) && lat !== null && lng !== null
        ? { lat, lng, accuracy: number(body.accuracy, 1e6), at: time(body.at) } : null;
      if (body.status === 'done' && !place) return null;
      // Not found yet, but it remembers an older place: worth showing if it's news.
      if (body.status === 'failed' && place && d.loc_at && place.at <= new Date(d.loc_at)) place = null;
      const bssid = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(body.bssid) ? body.bssid.toLowerCase() : null;
      const wifi = bssid ? { bssid, ssid: typeof body.ssid === 'string' ? body.ssid.slice(0, 64) : null, at: time(body.wifiAt) } : null;
      await store.saveLocation(d.id, { problem: body.status === 'done' ? null : body.status, place, wifi, at: clock() });
      return true;
    },
  };
}
