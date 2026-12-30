// Entry point: HTTP server for the phone API + chat bot (Mattermost or Slack) + background rules.
import net from 'node:net';
import express from 'express';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createStore } from './store.js';
import { createService, nullNotifier, UserError } from './service.js';
import { createApiRouter } from './api.js';
import { createAdminRouter } from './admin.js';
import { createMdm, createMdmWebhook } from './mdm.js';
import { createAppleBusiness } from './apple-business.js';
import { createIdentity } from './identity.js';
import { fileURLToPath } from 'node:url';
import { createApns } from './apns.js';
import { markdownDialect, slackDialect } from './format.js';

const config = loadConfig();

// Before opening the database: two servers on the same local database would damage it.
const portError = await new Promise((resolve) => {
  const probe = net.createServer().once('error', resolve);
  probe.listen(config.port, () => probe.close(() => resolve(null)));
});
if (portError) {
  console.error(portError.code === 'EADDRINUSE'
    ? `Can't start: port ${config.port} is already in use, by DeviceTrack or another app. Stop that one, or set another PORT in server/.env.`
    : `Can't start on port ${config.port}: ${portError.message}`);
  process.exit(1);
}

const db = await createDb(config.databaseUrl);
const store = createStore(db);
const apns = createApns(config.apns);
const pushOnly = { ...nullNotifier, push: (d, m) => (apns && d.push_token ? apns.send(d.push_token, d.push_env, m) : false) };

let httpApp = express();
let notifier = pushOnly;
let fmt = markdownDialect(config.timeZone);
let fetchUsers = null;      // () => [{id, name, handle}]
let fetchOneUser = null;    // (id) => {id, name, handle}
let attachChat = () => {};  // (ctx) => void, registers the chat routes/handlers
let startHttp = () => new Promise((resolve, reject) => httpApp.listen(config.port, (e) => (e ? reject(e) : resolve())));

const mmMissing = ['url', 'botToken', 'slashTokens', 'callbackUrl'].filter((k) => !config.mattermost[k]?.length);
if (config.chat === 'mattermost' && mmMissing.length) {
  const envNames = { url: 'MATTERMOST_URL', botToken: 'MATTERMOST_BOT_TOKEN', slashTokens: 'MATTERMOST_SLASH_TOKEN', callbackUrl: 'PUBLIC_URL' };
  console.warn(`[chat] Mattermost is not set up yet (missing ${mmMissing.map((k) => envNames[k]).join(', ')}): running the phone API only. Run the Mattermost setup script, then restart.`);
  config.chat = 'none';
}

if (config.chat === 'mattermost') {
  const mm = await import('./mattermost.js');
  const c = config.mattermost;
  const client = mm.createMattermostClient(c);
  const dashboard = mm.createDashboard({
    client, store, fmt, offices: config.offices, missingDays: config.rules.missingDays, channelId: c.dashboardChannel,
  });
  notifier = mm.createMattermostNotifier(client, c, { apns, dashboard });
  fetchUsers = () => mm.fetchMattermostUsers(client, c);
  fetchOneUser = async (id) => mm.mmUser(await client.getUser(id));
  attachChat = (ctx) => httpApp.use('/mattermost', mm.createMattermostRouter(ctx, c));
  dashboard.schedule();
} else if (config.chat === 'slack') {
  const { default: bolt } = await import('@slack/bolt');
  const sl = await import('./slack.js');
  const receiver = new bolt.ExpressReceiver({ signingSecret: config.slack.signingSecret, endpoints: '/slack/events' });
  const app = new bolt.App({ token: config.slack.botToken, receiver });
  httpApp = receiver.app;
  fmt = slackDialect;
  notifier = sl.createSlackNotifier(app.client, config.slack, apns);
  fetchUsers = () => sl.fetchSlackUsers(app.client, config.slack.developersChannel);
  fetchOneUser = async (id) => sl.slackUser((await app.client.users.info({ user: id })).user);
  attachChat = (ctx) => sl.registerSlack(app, ctx);
  startHttp = () => app.start(config.port);
} else if (!mmMissing.length || !process.env.MATTERMOST_URL) {
  console.warn('[chat] No chat platform configured (MATTERMOST_URL or SLACK_BOT_TOKEN): running the phone API only.');
}

// Developers added by hand (no chat account, or no chat platform at all). Added once; the dashboard manages them after that.
if (config.developers.length) await store.seedManualUsers(config.developers);

httpApp.set('trust proxy', config.trustProxy);
const mdm = config.iosLock === 'apple-business'
  ? createAppleBusiness({ store, bundleId: config.mdm.bundleId })
  : createMdm({ store, config: config.mdm, identity: createIdentity });
if (config.iosLock === 'own-mdm' && !mdm.enabled) console.warn('[mdm] Our own MDM is off: MDM_URL, MDM_API_KEY, MDM_WEBHOOK_KEY or IOS_BUNDLE_ID is missing.');
const service = createService({ store, notifier, mdm, offices: config.offices, rules: config.rules, phonesAddProjects: config.phonesAddProjects, fmt, pushReady: !!apns });

async function syncUsers() {
  if (!fetchUsers) return 0;
  const users = await fetchUsers();
  await store.replaceUsers(users);
  return users.length;
}

async function resolveUser(userId) {
  const known = await store.getUser(userId);
  if (known) return known;
  if (!fetchOneUser || !userId) throw new UserError('Unknown developer.');
  await store.upsertUser(await fetchOneUser(userId));
  return store.getUser(userId);
}

attachChat({
  store, service, offices: config.offices, rules: config.rules, adminUsers: config.adminUsers,
  resolveUser, syncUsers, dm: notifier.dm,
});

httpApp.get('/health', (req, res) => res.json({ ok: true, chat: config.chat }));
if (mdm.webhook) httpApp.use('/mdm-webhook', createMdmWebhook(mdm));
// Web dashboard: one static page + its API. Mounted before the phone API, which requires a device token.
const dashboardPage = fileURLToPath(new URL('../public/index.html', import.meta.url));
httpApp.get('/', (req, res) => res.set('Cache-Control', 'no-store').sendFile(dashboardPage));
httpApp.use('/api/admin', createAdminRouter({ store, service, config }));
httpApp.use('/api', createApiRouter({ store, service, config }));

await startHttp();
console.log(`DeviceTrack listening on :${config.port} · chat: ${config.chat} · offices: ${config.offices.map((o) => o.id).join(', ') || 'none configured'}`);

// Keep the developer list fresh, and run the background rules.
const logErr = (what) => (e) => console.error(`[${what}]`, e?.message || e);
if (apns) setInterval(() => service.ios.nudge().catch(logErr('push')), 5 * 60 * 1000); // iPhones that still have to say where they are
if (fetchUsers) {
  syncUsers().then((n) => console.log(`[chat] synced ${n} developers`), logErr('sync'));
  setInterval(() => syncUsers().catch(logErr('sync')), 30 * 60 * 1000); // new teammates show up on phones within 30 min
}
if (mdm.webhook) mdm.reconcile().catch(logErr('mdm'));
setInterval(() => service.runRules().catch(logErr('rules')), config.rules.intervalMinutes * 60 * 1000);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await db.close().catch(() => {});
    process.exit(0);
  });
}
