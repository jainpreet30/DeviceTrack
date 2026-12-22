// Mattermost adapter: the /device slash command, interactive buttons, DMs from a bot account,
// the developer list, and a live dashboard post that is edited whenever something changes
// (Mattermost has no App Home, so the dashboard post stands in for it).
import crypto from 'node:crypto';
import express from 'express';
import { handleAction, handleCommand } from './bot.js';
import { deviceSpec, isStale, locationText } from './format.js';
import { UserError } from './service.js';

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// ---------- REST client (Mattermost API v4, bot access token) ----------

export function createMattermostClient({ url, botToken }, fetchImpl = globalThis.fetch) {
  const base = `${String(url).replace(/\/+$/, '')}/api/v4`;
  let me = null;
  const dmChannels = new Map();

  async function api(method, path, body) {
    const res = await fetchImpl(base + path, {
      method,
      headers: { authorization: `Bearer ${botToken}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) {
      const err = new Error(`Mattermost ${method} ${path} → ${res.status}: ${data?.message ?? text}`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  const client = {
    api,
    me: async () => (me ??= await api('GET', '/users/me')),
    getUser: (id) => api('GET', `/users/${encodeURIComponent(id)}`),
    async dmChannel(userId) {
      if (dmChannels.has(userId)) return dmChannels.get(userId);
      const bot = await client.me();
      const ch = await api('POST', '/channels/direct', [bot.id, userId]);
      dmChannels.set(userId, ch.id);
      return ch.id;
    },
    createPost: (post) => api('POST', '/posts', post),
    patchPost: (id, patch) => api('PUT', `/posts/${encodeURIComponent(id)}/patch`, patch),
    pinPost: (id) => api('POST', `/posts/${encodeURIComponent(id)}/pin`),
    /** Active users in a channel, a team, or the whole server. */
    async listUsers({ inChannel, inTeam } = {}) {
      const out = [];
      for (let page = 0; page < 100; page++) {
        const q = new URLSearchParams({ page: String(page), per_page: '200', active: 'true' });
        if (inChannel) q.set('in_channel', inChannel);
        else if (inTeam) q.set('in_team', inTeam);
        const batch = await api('GET', `/users?${q}`);
        out.push(...batch);
        if (batch.length < 200) break;
      }
      return out;
    },
  };
  return client;
}

export function mmUser(u) {
  const full = [u.first_name, u.last_name].filter(Boolean).join(' ').trim();
  return { id: u.id, name: full || u.nickname || u.username, handle: u.username };
}

export async function fetchMattermostUsers(client, { developersChannel, teamId }) {
  const bot = await client.me();
  const users = await client.listUsers({ inChannel: developersChannel, inTeam: teamId });
  return users.filter((u) => !u.is_bot && !u.delete_at && u.id !== bot.id).map(mmUser);
}

// ---------- buttons ----------

/**
 * Buttons are only ever sent in a DM to one person. The signature binds each button to that
 * person, so nobody else can trigger it by calling the callback URL themselves.
 */
export const signAction = (secret, action, value, to) =>
  crypto.createHmac('sha256', secret).update(`${action}|${value}|${to}`).digest('hex');

export function actionAttachments(buttons, toUserId, { callbackUrl, actionSecret }) {
  return [{
    actions: buttons.map((b, i) => ({
      id: `${b.action.replace(/[^a-z0-9]/gi, '')}${i}`,
      name: b.label,
      type: 'button',
      style: b.style === 'primary' ? 'primary' : 'default',
      integration: {
        url: `${String(callbackUrl).replace(/\/+$/, '')}/mattermost/actions`,
        context: { action: b.action, value: b.value, to: toUserId, sig: signAction(actionSecret, b.action, b.value, toUserId) },
      },
    })),
  }];
}

// ---------- live dashboard ----------

const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

export function dashboardMarkdown(devices, { fmt, offices, missingDays = 3, now = new Date() }) {
  const free = devices.filter((d) => !d.holder_id).length;
  const lines = [
    '#### 📱 Test devices',
    `${devices.length} device${devices.length === 1 ? '' : 's'} · ${free} free · updated ${fmt.date(now, now)} · \`/device help\``,
    '',
  ];
  if (devices.length === 0) {
    lines.push('No devices yet. Install the DeviceTrack app on a test phone to add it.');
    return lines.join('\n');
  }
  lines.push('| # | Device | OS | Status | Where |', '|---|---|---|---|---|');
  for (const d of devices) {
    let status = d.holder_id ? `🔴 ${d.holder_name} · since ${fmt.date(d.held_since, now)}` : '🟢 Free';
    if (isStale(d, missingDays, now)) status += ' · ⚠️ no signal';
    lines.push(`| ${d.id} | ${cell(d.name)} | ${cell(deviceSpec(d))} | ${cell(status)} | ${cell(locationText(d, offices))} |`);
  }
  return lines.join('\n');
}

export function createDashboard({ client, store, fmt, offices, missingDays, channelId, debounceMs = 3000, clock = () => new Date() }) {
  const key = `mm_dashboard_post:${channelId}`;
  let timer = null;

  async function update() {
    if (!channelId) return;
    const message = dashboardMarkdown(await store.listDevices(), { fmt, offices, missingDays, now: clock() });
    const postId = await store.getKv(key);
    if (postId) {
      try {
        await client.patchPost(postId, { message });
        return;
      } catch (e) {
        if (e.status !== 404 && e.status !== 403) throw e; // post was deleted: make a new one
      }
    }
    const post = await client.createPost({ channel_id: channelId, message });
    await store.setKv(key, post.id);
    await client.pinPost(post.id).catch(() => {}); // pinning is optional
  }

  /** Coalesces bursts of changes into one edit. */
  function schedule() {
    if (!channelId) return Promise.resolve();
    clearTimeout(timer);
    timer = setTimeout(() => update().catch((e) => console.error('[dashboard]', e.message)), debounceMs);
    timer.unref?.();
    return Promise.resolve();
  }

  return { update, schedule };
}

// ---------- notifier ----------

export function createMattermostNotifier(client, cfg, { apns, dashboard }) {
  return {
    log: async (text) => {
      if (cfg.logChannel) await client.createPost({ channel_id: cfg.logChannel, message: text });
    },
    dm: async (userId, text, buttons) => {
      const channelId = await client.dmChannel(userId);
      await client.createPost({
        channel_id: channelId,
        message: text,
        ...(buttons?.length ? { props: { attachments: actionAttachments(buttons, userId, cfg) } } : {}),
      });
    },
    push: async (device, message) => {
      if (!apns || !device.push_token) return false;
      return apns.send(device.push_token, device.push_env, message);
    },
    changed: () => dashboard?.schedule(),
  };
}

// ---------- HTTP endpoints Mattermost calls ----------

/**
 * POST /mattermost/command  – the /device slash command (verified with its token)
 * POST /mattermost/actions  – button clicks (verified with the button signature)
 */
export function createMattermostRouter(ctx, cfg) {
  const router = express.Router();
  const errorText = (e) => {
    if (!(e instanceof UserError)) console.error('[mattermost]', e);
    return `⚠️ ${e instanceof UserError ? e.message : 'Something went wrong. Try again.'}`;
  };

  router.post('/command', express.urlencoded({ extended: false }), express.json(), async (req, res) => {
    const b = req.body || {};
    if (!cfg.slashTokens.some((t) => safeEqual(t, b.token))) {
      return res.status(401).json({ response_type: 'ephemeral', text: 'Invalid slash command token.' });
    }
    let msg;
    try {
      msg = await handleCommand(b.text, b.user_id, ctx);
    } catch (e) {
      msg = { text: errorText(e) };
    }
    res.json({ response_type: 'ephemeral', text: msg.text });
  });

  router.post('/actions', express.json(), async (req, res) => {
    const b = req.body || {};
    const c = b.context || {};
    if (!c.sig || !safeEqual(c.sig, signAction(cfg.actionSecret, c.action, c.value, c.to))) {
      return res.status(403).json({ ephemeral_text: 'This button could not be verified.' });
    }
    if (c.to !== b.user_id) return res.json({ ephemeral_text: 'This button is for someone else.' });
    try {
      const result = await handleAction(c.action, c.value, b.user_id, ctx);
      res.json({ update: { message: result.text, props: {} } }); // replaces the message, removes the buttons
    } catch (e) {
      res.json({ ephemeral_text: errorText(e) });
    }
  });

  return router;
}
