// What a phone says about itself with every request, in one header:
//   X-DT-Info: {"app":"1.1","os":"14","pending":0,"wifi":"connected","mobile":"on","protection":"admin"}
// Older app versions don't send it.
const WIFI = new Set(['connected', 'on', 'off', 'not_connected']);
const MOBILE = new Set(['on', 'off', 'airplane', 'no_sim']);
const PROTECTION = new Set(['owner', 'admin', 'none']);
const WIFI_FRESH_MS = 5 * 60 * 1000;

export function parseInfo(header) {
  if (!header || header.length > 500) return null;
  let o;
  try { o = JSON.parse(header); } catch { return null; }
  if (!o || typeof o !== 'object') return null;
  const text = (v) => (typeof v === 'string' && /^[\w .()+-]{1,20}$/.test(v) ? v : null);
  return {
    app: text(o.app),
    os: text(o.os),
    pending: Number.isInteger(o.pending) ? Math.min(Math.max(o.pending, 0), 999) : 0,
    wifi: WIFI.has(o.wifi) ? o.wifi : null,
    mobile: MOBILE.has(o.mobile) ? o.mobile : null, // iPhones don't say
    protection: PROTECTION.has(o.protection) ? o.protection : null,
  };
}

/** Is it worth writing down? */
export const infoChanged = (d, i, now) => (i.app && i.app !== d.app_version) || (i.os && i.os !== d.os_version)
  || i.pending !== d.sync_pending || (i.protection && i.protection !== d.protection) || (i.mobile && i.mobile !== d.mobile_state)
  || (i.wifi && (i.wifi !== d.wifi_state || now - new Date(d.wifi_at ?? 0) > WIFI_FRESH_MS));

/** "1.10" is newer than "1.9". */
export function compareVersions(a, b) {
  const [x, y] = [a, b].map((v) => String(v ?? '').split(/[^\d]+/).map(Number));
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
}
