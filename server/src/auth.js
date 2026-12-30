// Who may use the dashboard. Each person has an account: "admin" (everything) or "developer" (see, check out, return).
// Until the first account is made, DASHBOARD_PASSWORD lets anyone in as an admin, so there's a way to make it.
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { hashToken } from './store.js';

const scrypt = promisify(crypto.scrypt);
export const ROLES = new Set(['admin', 'developer']);
export const MIN_PASSWORD = 8;

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  return `${salt.toString('hex')}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}
async function checkPassword(password, stored) {
  const [salt, hash] = stored.split(':').map((h) => Buffer.from(h, 'hex'));
  return crypto.timingSafeEqual(await scrypt(password, salt, 64), hash);
}
const DUMMY = hashPassword('nobody'); // so an unknown username takes as long as a wrong password

export function sameText(a, b) {
  const h = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
}

/** Slows down guessing: after `max` wrong tries from one address, none is looked at for a while. */
export function createLimiter({ max = 10, minutes = 10, clock = () => new Date() } = {}) {
  const tries = new Map(); // ip -> { n, until }
  const get = (ip) => {
    const t = tries.get(ip);
    if (t && t.until <= +clock()) { tries.delete(ip); return null; }
    return t;
  };
  return {
    blocked: (ip) => (get(ip)?.n ?? 0) >= max,
    failed(ip) {
      if (tries.size > 5000) for (const k of [...tries.keys()]) get(k);
      const t = get(ip) ?? { n: 0 };
      tries.set(ip, { n: t.n + 1, until: +clock() + minutes * 60 * 1000 });
    },
  };
}
export const TOO_MANY = 'Too many wrong tries. Wait 10 minutes and try again.';

export function createAuth({ store, config, clock = () => new Date() }) {
  const hours = config.sessionHours || 12;
  const expires = () => new Date(+clock() + hours * 3600 * 1000);
  let hasAccounts = false; // accounts are never deleted, so once true it stays true

  const auth = {
    async accountsExist() {
      hasAccounts ||= (await store.listAccounts()).length > 0;
      return hasAccounts;
    },
    async sharedAllowed() {
      return !!config.dashboardPassword && (config.sharedPasswordLogin === true || !(await auth.accountsExist()));
    },
    /** Returns { token, user }, or null when it's wrong. */
    async login(username, password) {
      const account = username ? await store.accountByUsername(username) : null;
      const right = await checkPassword(password, account?.password_hash ?? await DUMMY);
      let user = right && account?.active ? { id: account.id, name: account.name, role: account.role } : null;
      if (!user && await auth.sharedAllowed() && sameText(password, config.dashboardPassword)) {
        user = { id: null, name: username || 'dashboard', role: 'admin' };
      }
      if (!user) return null;
      const token = crypto.randomBytes(32).toString('hex');
      await store.addLogin({ tokenHash: hashToken(token), accountId: user.id, name: user.name, expiresAt: expires() });
      return { token, user };
    },
    checks: (account, password) => checkPassword(password, account.password_hash),
    async session(token) {
      const s = await store.getLogin(hashToken(token), clock());
      if (!s || (s.account_id == null && !(await auth.sharedAllowed()))) return null;
      // Signed out after a while without use. Written down now and then, not on every request.
      if (new Date(s.expires_at) - clock() < (hours - 0.25) * 3600 * 1000) await store.extendLogin(s.token_hash, expires());
      return { id: s.account_id, username: s.username, name: s.name, role: s.role, tokenHash: s.token_hash };
    },
  };
  return auth;
}

/** The key phones enroll with: ENROLL_KEY, until a new one is made (or enrolling is turned off) on the dashboard. */
export function createEnrollKey({ store, envKey }) {
  const KEY = 'enroll_key';
  return {
    async status() {
      const saved = await store.getKv(KEY);
      return saved === 'off' ? 'off' : saved ? 'dashboard' : envKey ? 'env' : 'missing';
    },
    async matches(key) {
      const saved = await store.getKv(KEY);
      if (saved === 'off') return false;
      return saved ? sameText(hashToken(key), saved) : !!envKey && sameText(key, envKey);
    },
    /** Shown once: only its hash is kept. */
    async rotate() {
      const key = crypto.randomBytes(12).toString('hex').match(/.{6}/g).join('-');
      await store.setKv(KEY, hashToken(key));
      return key;
    },
    turnOff: () => store.setKv(KEY, 'off'),
  };
}
