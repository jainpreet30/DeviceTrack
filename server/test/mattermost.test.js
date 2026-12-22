import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createDb } from '../src/db.js';
import { createStore } from '../src/store.js';
import { createService } from '../src/service.js';
import { markdownDialect } from '../src/format.js';
import { handleCommand } from '../src/bot.js';
import {
  createMattermostNotifier, createMattermostRouter, createDashboard, dashboardMarkdown,
  fetchMattermostUsers, signAction, createMattermostClient,
} from '../src/mattermost.js';

const offices = [{ id: 'A', name: 'Office A', ips: ['203.0.113.10'] }, { id: 'B', name: 'Office B', ips: ['198.51.100.0/24'] }];
const cfg = {
  slashTokens: ['slash-token'], logChannel: 'LOGCH', callbackUrl: 'https://dt.example.com',
  actionSecret: 'test-secret', dashboardChannel: 'DASH',
};
const fmt = markdownDialect('Asia/Kolkata');

/** In-memory stand-in for the Mattermost REST API. */
function fakeClient() {
  const posts = new Map();
  let n = 0;
  const users = {
    u_rahul: { id: 'u_rahul', username: 'rahul', first_name: 'Rahul', last_name: 'S', delete_at: 0 },
    u_priya: { id: 'u_priya', username: 'priya', first_name: 'Priya', last_name: '', delete_at: 0 },
    u_bot: { id: 'u_bot', username: 'devicetrack', is_bot: true, delete_at: 0 },
    u_gone: { id: 'u_gone', username: 'gone', delete_at: 123 },
  };
  return {
    posts,
    me: async () => users.u_bot,
    getUser: async (id) => users[id],
    dmChannel: async (userId) => `dm_${userId}`,
    createPost: async (p) => { const id = `post${++n}`; posts.set(id, { id, ...p }); return { id, ...p }; },
    patchPost: async (id, patch) => {
      if (!posts.has(id)) { const e = new Error('gone'); e.status = 404; throw e; }
      Object.assign(posts.get(id), patch);
      return posts.get(id);
    },
    pinPost: async () => ({}),
    listUsers: async () => Object.values(users),
  };
}

let store, service, client, server, base, ctx;

beforeEach(async () => {
  store = createStore(await createDb('pglite:memory'));
  client = fakeClient();
  const dashboard = createDashboard({ client, store, fmt, offices, channelId: cfg.dashboardChannel, debounceMs: 0 });
  const notifier = createMattermostNotifier(client, cfg, { apns: null, dashboard });
  service = createService({ store, notifier, offices, fmt });
  await store.replaceUsers(await fetchMattermostUsers(client, {}));
  ctx = {
    store, service, offices, rules: { missingDays: 3 }, adminUsers: [],
    resolveUser: (id) => store.getUser(id), syncUsers: async () => 0, dm: notifier.dm,
  };
  const app = express();
  app.use('/mattermost', createMattermostRouter(ctx, cfg));
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}/mattermost`;
});

afterEach(() => new Promise((resolve) => server.close(resolve)));

const flush = () => new Promise((r) => setTimeout(r, 20));
const enroll = async (name) => (await store.enrollDevice({ name, platform: 'android', osVersion: '14' })).device;

async function slash(text, userId, token = 'slash-token') {
  const res = await fetch(`${base}/command`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token, text, user_id: userId, command: '/device', channel_id: 'C1' }),
  });
  return { status: res.status, body: await res.json() };
}

async function click(context, userId) {
  const res = await fetch(`${base}/actions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ user_id: userId, post_id: 'p', context }),
  });
  return { status: res.status, body: await res.json() };
}

test('developer list skips bots and deactivated users, keeps usernames', async () => {
  const users = await store.listActiveUsers();
  assert.deepEqual(users.map((u) => u.name), ['Priya', 'Rahul S']);
  assert.equal((await store.getUser('u_rahul')).handle, 'rahul');
});

test('markdown dialect: bold, @mentions, dates in the configured time zone', () => {
  const now = new Date('2026-12-21T10:00:00Z');
  assert.equal(fmt.b('x'), '**x**');
  assert.equal(fmt.mention({ id: 'u1', handle: 'rahul' }), '@rahul');
  assert.equal(fmt.date(new Date('2026-12-21T05:50:00Z'), now), 'today 11:20'); // IST = UTC+5:30
  assert.equal(fmt.date(new Date('2026-12-20T05:50:00Z'), now), 'yesterday 11:20');
  assert.match(fmt.date(new Date('2026-12-01T05:50:00Z'), now), /^1 Dec,? 11:20$/);
});

test('slash command: token is checked, replies are ephemeral Markdown', async () => {
  const d = await enroll('Pixel 7');
  await service.report(d, '203.0.113.10');

  assert.equal((await slash('list', 'u_rahul', 'wrong')).status, 401);

  let r = await slash('take pixel 7', 'u_rahul');
  assert.equal(r.status, 200);
  assert.equal(r.body.response_type, 'ephemeral');
  assert.match(r.body.text, /✅ \*\*#1 Pixel 7\*\* is now under your name/);

  r = await slash('pixel', 'u_priya');
  assert.match(r.body.text, /🔴 @rahul · Office A · since/);
});

test('request → DM with signed buttons → holder clicks "Hand it over"', async () => {
  const d = await enroll('Pixel 7');
  await service.checkout(d.id, 'u_rahul', 'app');

  const r = await slash(`request #${d.id}`, 'u_priya');
  assert.match(r.body.text, /Asked @rahul/);
  await flush();

  const dm = [...client.posts.values()].find((p) => p.channel_id === 'dm_u_rahul' && p.props);
  assert.ok(dm, 'holder got a DM with buttons');
  assert.match(dm.message, /@priya needs \*\*#1 Pixel 7\*\*/);
  const [handover] = dm.props.attachments[0].actions;
  assert.equal(handover.integration.url, 'https://dt.example.com/mattermost/actions');
  assert.match(handover.id, /^[a-z0-9]+$/i);
  const context = handover.integration.context;

  // Someone else can't press the holder's button...
  let res = await click(context, 'u_priya');
  assert.match(res.body.ephemeral_text, /for someone else/);
  // ...or forge one.
  res = await click({ ...context, to: 'u_priya', sig: signAction('guess', context.action, context.value, 'u_priya') }, 'u_priya');
  assert.equal(res.status, 403);
  assert.equal((await store.getDevice(d.id)).holder_id, 'u_rahul');

  res = await click(context, 'u_rahul');
  assert.equal(res.status, 200);
  assert.match(res.body.update.message, /handed over to @priya/);
  assert.deepEqual(res.body.update.props, {});
  assert.equal((await store.getDevice(d.id)).holder_id, 'u_priya');
  await flush();
  assert.ok([...client.posts.values()].some((p) => p.channel_id === 'dm_u_priya' && /handed you/.test(p.message)));
});

test('log channel gets check-outs with names, not pings', async () => {
  const d = await enroll('Galaxy S23');
  await service.checkout(d.id, 'u_priya', 'app');
  await flush();
  const log = [...client.posts.values()].filter((p) => p.channel_id === 'LOGCH').map((p) => p.message);
  assert.ok(log.some((m) => m.includes('**#1 Galaxy S23** → **Priya**')), log.join('\n'));
  assert.ok(!log.some((m) => m.includes('@priya')));
});

test('live dashboard post is created once, then edited; recreated if deleted', async () => {
  const dash = createDashboard({ client, store, fmt, offices, channelId: 'DASH2', debounceMs: 0 });
  const d = await enroll('iPhone | 13');
  await dash.update();
  const id = await store.getKv('mm_dashboard_post:DASH2');
  assert.match(client.posts.get(id).message, /\| 1 \| iPhone \\\| 13 \| Android 14 \| 🟢 Free \| location unknown \|/);

  await service.checkout(d.id, 'u_rahul', 'app');
  await dash.update();
  assert.equal(await store.getKv('mm_dashboard_post:DASH2'), id, 'same post edited');
  assert.match(client.posts.get(id).message, /🔴 Rahul S · since/);

  client.posts.delete(id);
  await dash.update();
  const newId = await store.getKv('mm_dashboard_post:DASH2');
  assert.notEqual(newId, id);
  assert.ok(client.posts.has(newId));
});

test('dashboard markdown with no devices', () => {
  const md = dashboardMarkdown([], { fmt, offices });
  assert.match(md, /0 devices · 0 free/);
  assert.match(dashboardMarkdown([{ id: 1, name: 'X', platform: 'ios', last_seen: new Date() }], { fmt, offices }), /1 device · 1 free/);
  assert.match(md, /No devices yet/);
});

test('REST client sends the bot token and surfaces errors with status', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.endsWith('/users/me')) return new Response(JSON.stringify({ id: 'bot1' }), { status: 200 });
    if (url.endsWith('/channels/direct')) return new Response(JSON.stringify({ id: 'dmch' }), { status: 201 });
    return new Response(JSON.stringify({ message: 'nope' }), { status: 403 });
  };
  const c = createMattermostClient({ url: 'https://mm.example.com/', botToken: 'tok' }, fakeFetch);
  assert.equal(await c.dmChannel('u1'), 'dmch');
  assert.equal(await c.dmChannel('u1'), 'dmch');
  assert.equal(calls.filter((x) => x.url.endsWith('/channels/direct')).length, 1, 'DM channel cached');
  assert.equal(calls[0].opts.headers.authorization, 'Bearer tok');
  assert.equal(calls[1].opts.body, JSON.stringify(['bot1', 'u1']));
  await assert.rejects(c.createPost({}), (e) => e.status === 403 && /nope/.test(e.message));
});

test('commands work with Markdown formatting end to end', async () => {
  const d = await enroll('Pixel 8');
  const r = await handleCommand('', 'u_rahul', ctx);
  assert.match(r.text, /^\*\*1 device\(s\)\*\* · 1 free/);
  assert.ok(d);
});
