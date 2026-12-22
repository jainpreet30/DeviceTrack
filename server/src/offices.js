// Works out which office a request came from, using the office's public IP.
// The two offices are on different networks, so the public IP the server sees
// tells us where the phone is, with no location permission needed on the phone.

export function normalizeIp(ip) {
  if (!ip) return '';
  let s = String(ip).trim().toLowerCase();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  if (s.startsWith('::ffff:') && s.includes('.')) s = s.slice(7); // IPv4-mapped IPv6
  return s;
}

function parseV4(s) {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = (n << 8n) + BigInt(v);
  }
  return n;
}

function parseV6(s) {
  if (!s.includes(':')) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  let parts;
  if (halves.length === 2) {
    const tail = halves[1] ? halves[1].split(':') : [];
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    parts = [...head, ...Array(fill).fill('0'), ...tail];
  } else {
    parts = head;
  }
  if (parts.length !== 8) return null;
  let n = 0n;
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    n = (n << 16n) + BigInt(parseInt(p, 16));
  }
  return n;
}

export function parseIp(ip) {
  const s = normalizeIp(ip);
  const v4 = parseV4(s);
  if (v4 !== null) return { bits: 32, n: v4 };
  const v6 = parseV6(s);
  if (v6 !== null) return { bits: 128, n: v6 };
  return null;
}

/** Does `ip` match `rule` (a single address or a CIDR range like 203.0.113.0/24)? */
export function ipMatches(ip, rule) {
  const addr = parseIp(ip);
  if (!addr) return false;
  const [base, prefixRaw] = String(rule).trim().split('/');
  const net = parseIp(base);
  if (!net || net.bits !== addr.bits) return false;
  const prefix = prefixRaw === undefined ? net.bits : Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > net.bits) return false;
  const shift = BigInt(net.bits - prefix);
  return addr.n >> shift === net.n >> shift;
}

export function officeForIp(ip, offices) {
  return offices.find((o) => o.ips.some((rule) => ipMatches(ip, rule))) ?? null;
}

export function officeName(offices, id) {
  if (!id) return null;
  return offices.find((o) => o.id === id)?.name ?? id;
}
