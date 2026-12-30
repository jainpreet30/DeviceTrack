// All configuration comes from environment variables (see .env.example).
import crypto from 'node:crypto';

function num(value, fallback) {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
}

/**
 * OFFICES is JSON: [{"id":"A","name":"Office A","ips":["203.0.113.10","2001:db8:1::/48"]}, ...]
 * `ips` are the office's public IPs (as seen by the server), single addresses or CIDR ranges.
 */
export function parseOffices(raw) {
  if (!raw || !raw.trim()) return [];
  let list;
  try {
    list = JSON.parse(raw);
  } catch (e) {
    throw new Error(`OFFICES is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(list)) throw new Error('OFFICES must be a JSON array');
  return list.map((o, i) => {
    if (!o || typeof o.id !== 'string' || !o.id) throw new Error(`OFFICES[${i}] needs a string "id"`);
    const ips = Array.isArray(o.ips) ? o.ips.map(String) : [];
    return { id: o.id, name: typeof o.name === 'string' && o.name ? o.name : `Office ${o.id}`, ips };
  });
}

function parseTrustProxy(raw) {
  if (raw === undefined || raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  const n = Number(raw);
  return Number.isInteger(n) ? n : raw; // express also accepts 'loopback', CIDR lists, ...
}

/** DEVELOPERS=Rahul,Priya,Amit → [{ id: 'dev-rahul', name: 'Rahul' }, ...] */
export function parseDevelopers(raw) {
  const seen = new Set();
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean)
    .map((name) => ({ id: `dev-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x'}`, name }))
    .filter((u) => !seen.has(u.id) && seen.add(u.id));
}

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

/** 'mattermost' or 'slack'; CHAT_PLATFORM wins, otherwise whichever is configured. */
function chatPlatform(env) {
  const p = (env.CHAT_PLATFORM || '').trim().toLowerCase();
  if (p === 'mattermost' || p === 'slack' || p === 'none') return p;
  if (p) throw new Error('CHAT_PLATFORM must be mattermost, slack or none');
  if (env.MATTERMOST_URL) return 'mattermost';
  if (env.SLACK_BOT_TOKEN) return 'slack';
  return 'none';
}

/** How iPhones and iPads are locked until check-in: '' (not), 'apple-business', or 'own-mdm' (whenever MDM_URL is set). */
function iosLock(env) {
  const v = (env.IOS_LOCK || '').trim().toLowerCase();
  if (v && v !== 'apple-business' && v !== 'own-mdm') throw new Error('IOS_LOCK must be apple-business or own-mdm');
  return v || (env.MDM_URL ? 'own-mdm' : '');
}

export function loadConfig(env = process.env) {
  const mmBotToken = env.MATTERMOST_BOT_TOKEN || '';
  return {
    chat: chatPlatform(env),
    timeZone: env.TIMEZONE || 'UTC',
    port: num(env.PORT, 3000),
    databaseUrl: env.DATABASE_URL || 'pglite:./data/pglite',
    enrollKey: env.ENROLL_KEY || '',
    offices: parseOffices(env.OFFICES),
    // May people add a project themselves while checking in?
    phonesAddProjects: env.PHONES_ADD_PROJECTS !== 'false',
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    adminUsers: list(env.ADMIN_USERS),
    // Names shown on the phones when no chat platform is connected (local testing).
    developers: parseDevelopers(env.DEVELOPERS),
    // Web dashboard at / ; turned off when empty.
    dashboardPassword: env.DASHBOARD_PASSWORD || '',
    // The shared password stops working once people have their own accounts. 'true' lets it in again, e.g. when
    // the only admin forgot theirs.
    sharedPasswordLogin: env.SHARED_PASSWORD_LOGIN === 'true',
    sessionHours: num(env.SESSION_HOURS, 12),
    mattermost: {
      url: env.MATTERMOST_URL || '',
      botToken: mmBotToken,
      slashTokens: list(env.MATTERMOST_SLASH_TOKEN),
      logChannel: env.MATTERMOST_LOG_CHANNEL || '',
      developersChannel: env.MATTERMOST_DEVELOPERS_CHANNEL || '',
      teamId: env.MATTERMOST_TEAM_ID || '',
      dashboardChannel: env.MATTERMOST_DASHBOARD_CHANNEL || '',
      // Address Mattermost uses to reach this server (for button clicks).
      callbackUrl: env.PUBLIC_URL || '',
      // Signs buttons; defaults to a value derived from the bot token.
      actionSecret: env.MATTERMOST_ACTION_SECRET
        || (mmBotToken ? crypto.createHash('sha256').update(`devicetrack-actions:${mmBotToken}`).digest('hex') : ''),
    },
    slack: {
      botToken: env.SLACK_BOT_TOKEN || '',
      signingSecret: env.SLACK_SIGNING_SECRET || '',
      logChannel: env.SLACK_LOG_CHANNEL || '',
      developersChannel: env.SLACK_DEVELOPERS_CHANNEL || '',
    },
    rules: {
      autoReturnHours: num(env.AUTO_RETURN_HOURS, 2),
      remindAfterHours: num(env.REMIND_AFTER_HOURS, 48),
      missingDays: num(env.MISSING_DAYS, 3),
      wifiOffAfterMinutes: num(env.WIFI_OFF_AFTER_MINUTES, 0),
      offlineAfterMinutes: num(env.OFFLINE_AFTER_MINUTES, 45),
      pushCooldownMinutes: num(env.PUSH_COOLDOWN_MINUTES, 60),
      intervalMinutes: num(env.RULES_INTERVAL_MINUTES, 10),
    },
    iosLock: iosLock(env),
    // Our own MDM for iPhones and iPads (deploy/README-MDM.md). Off unless MDM_URL is set.
    mdm: {
      url: env.MDM_URL || '',
      apiKey: env.MDM_API_KEY || '',
      webhookKey: env.MDM_WEBHOOK_KEY || '',
      publicUrl: env.MDM_PUBLIC_URL || '',
      topic: env.MDM_TOPIC || '',
      caCert: env.MDM_CA_CERT || '',
      caKey: env.MDM_CA_KEY || '',
      bundleId: env.IOS_BUNDLE_ID || env.APNS_BUNDLE_ID || '',
    },
    apns: {
      keyP8: (env.APNS_KEY_P8 || '').replace(/\\n/g, '\n'),
      keyId: env.APNS_KEY_ID || '',
      teamId: env.APNS_TEAM_ID || '',
      bundleId: env.APNS_BUNDLE_ID || '',
    },
  };
}
