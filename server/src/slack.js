// Slack adapter: /device, buttons and the App Home dashboard, on top of bot.js.
import { statusLine, slackDialect } from './format.js';
import { handleAction, handleCommand } from './bot.js';
import { UserError } from './service.js';

/** Platform-neutral buttons → Slack blocks. */
export function buttonBlocks(text, buttons) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text } },
    {
      type: 'actions',
      elements: buttons.map((b) => ({
        type: 'button',
        text: { type: 'plain_text', text: b.label },
        action_id: b.action,
        value: b.value,
        ...(b.style === 'primary' ? { style: 'primary' } : {}),
      })),
    },
  ];
}

/** App Home: a live dashboard with a button per device. */
export function buildHome(devices, viewerId, { offices, missingDays = 3 }) {
  const free = devices.filter((d) => !d.holder_id).length;
  const blocks = [
    { type: 'header', text: { type: 'plain_text', text: '📱 Test devices' } },
    {
      type: 'context',
      elements: [{ type: 'mrkdwn', text: `${devices.length} devices · ${free} free · ${offices.map((o) => o.name).join(' / ') || 'no offices configured'} · \`/device help\`` }],
    },
  ];
  if (devices.length === 0) {
    blocks.push({ type: 'section', text: { type: 'mrkdwn', text: 'No devices yet. Install the DeviceTrack app on a test phone to add it.' } });
  }
  for (const d of devices.slice(0, 95)) {
    let button;
    if (!d.holder_id) button = { text: 'Take', action_id: 'dt_take', style: 'primary' };
    else if (d.holder_id === viewerId) button = { text: 'Return', action_id: 'dt_return' };
    else button = { text: 'Request', action_id: 'dt_request' };
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: statusLine(d, { fmt: slackDialect, offices, missingDays }) },
      accessory: {
        type: 'button',
        text: { type: 'plain_text', text: button.text },
        action_id: button.action_id,
        value: String(d.id),
        ...(button.style ? { style: button.style } : {}),
      },
    });
  }
  return { type: 'home', blocks };
}

const displayName = (u) => u.profile?.display_name || u.profile?.real_name || u.real_name || u.name || u.id;
export const slackUser = (u) => ({ id: u.id, name: displayName(u), handle: u.name });

/** The developer list: members of SLACK_DEVELOPERS_CHANNEL, or everyone. */
export async function fetchSlackUsers(client, developersChannel) {
  let allowed = null;
  if (developersChannel) {
    allowed = new Set();
    let cursor;
    do {
      const res = await client.conversations.members({ channel: developersChannel, limit: 500, cursor });
      res.members.forEach((m) => allowed.add(m));
      cursor = res.response_metadata?.next_cursor;
    } while (cursor);
  }
  const users = [];
  let cursor;
  do {
    const res = await client.users.list({ limit: 500, cursor });
    for (const u of res.members) {
      if (u.deleted || u.is_bot || u.id === 'USLACKBOT') continue;
      if (allowed && !allowed.has(u.id)) continue;
      users.push(slackUser(u));
    }
    cursor = res.response_metadata?.next_cursor;
  } while (cursor);
  return users;
}

export function createSlackNotifier(client, { logChannel }, apns) {
  return {
    log: async (text) => {
      if (logChannel) await client.chat.postMessage({ channel: logChannel, text, unfurl_links: false });
    },
    dm: async (userId, text, buttons) => {
      await client.chat.postMessage({ channel: userId, text, ...(buttons?.length ? { blocks: buttonBlocks(text, buttons) } : {}) });
    },
    push: async (device, message) => {
      if (!apns || !device.push_token) return false;
      return apns.send(device.push_token, device.push_env, message);
    },
    changed: async () => {}, // the App Home is rebuilt whenever someone opens it
  };
}

/** Wire the handlers into a Bolt app. ctx is the bot context (see bot.js). */
export function registerSlack(app, ctx) {
  const publishHome = async (client, userId) => {
    const devices = await ctx.store.listDevices();
    await client.views.publish({ user_id: userId, view: buildHome(devices, userId, { offices: ctx.offices, missingDays: ctx.rules.missingDays }) });
  };
  const errorText = (e) => {
    if (!(e instanceof UserError)) console.error('[slack]', e);
    return `⚠️ ${e instanceof UserError ? e.message : 'Something went wrong. Try again.'}`;
  };

  app.command('/device', async ({ command, ack, respond }) => {
    await ack();
    let msg;
    try {
      msg = await handleCommand(command.text, command.user_id, ctx);
    } catch (e) {
      msg = { text: errorText(e) };
    }
    await respond({ response_type: 'ephemeral', text: msg.text });
  });

  app.action(/^dt_/, async ({ action, body, ack, respond, client }) => {
    await ack();
    const userId = body.user.id;
    let result;
    try {
      result = await handleAction(action.action_id, action.value, userId, ctx);
    } catch (e) {
      result = { text: errorText(e) };
    }
    if (body.container?.type === 'view' || body.view) {
      await publishHome(client, userId);
      if (result?.text?.startsWith('⚠️')) await ctx.dm(userId, result.text);
    } else if (respond && result) {
      await respond({ replace_original: true, text: result.text });
    }
  });

  app.event('app_home_opened', async ({ event, client }) => {
    if (event.tab === 'home') await publishHome(client, event.user);
  });
}
