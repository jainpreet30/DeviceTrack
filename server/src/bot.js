// The /device command and button actions, independent of the chat platform.
// Slack (slack.js) and Mattermost (mattermost.js) only translate requests and replies.
import { deviceLabel, locationText, statusLine } from './format.js';
import { UserError, handoverButtons } from './service.js';
import { MAX } from './limits.js';

export function helpText(fmt) {
  return [
    `${fmt.b('DeviceTrack')}: who has which test phone`,
    '• `/device` or `/device list [android|ios|free|taken|<office>]`: all devices',
    '• `/device pixel 7` or `/device where pixel 7`: where is it, who has it',
    '• `/device take pixel 7`: put it under your name (also works from your laptop)',
    '• `/device return [pixel 7]`: give it back',
    '• `/device mine`: what you have right now',
    '• `/device request pixel 7`: ask whoever has it to hand it over',
    '• `/device rename #3 Pixel 7 (QA)` · `/device remove #3` · `/device sync`',
    'Devices can be named by number too: `#3`.',
  ].join('\n');
}

/**
 * ctx: { store, service, offices, rules, adminUsers,
 *        resolveUser(userId) → {id,name,handle}, syncUsers() → count, dm(userId, text, buttons?) }
 * Returns { text } for a reply only the caller sees.
 */
export async function handleCommand(text, userId, ctx) {
  const { store, service, offices } = ctx;
  const fmt = service.fmt;
  const b = fmt.b;
  const line = (d) => statusLine(d, { fmt, offices, missingDays: ctx.rules?.missingDays ?? 3 });
  const raw = String(text || '').trim();
  const [first = '', ...rest] = raw.split(/\s+/);
  const sub = first.toLowerCase();
  const arg = rest.join(' ').trim();

  /** Resolve a query to exactly one device, or explain why not. */
  async function pick(query, verb) {
    if (!query) return { error: `Which device? e.g. \`/device ${verb} pixel 7\` or \`/device ${verb} #3\`` };
    const found = await store.findDevices(query);
    if (found.length === 0) return { error: `No device matches “${query}”. Try \`/device list\`.` };
    if (found.length > 1) {
      return { error: `“${query}” matches ${found.length} devices. Say which one, e.g. \`/device ${verb} #${found[0].id}\`:\n${found.map(line).join('\n')}` };
    }
    return { device: found[0] };
  }

  async function where(query) {
    if (!query) return { text: helpText(fmt) };
    const found = await store.findDevices(query);
    if (found.length === 0) return { text: `No device matches “${query}”. Try \`/device list\`.` };
    return { text: found.map(line).join('\n') };
  }

  switch (sub) {
    case '':
    case 'list':
    case 'all': {
      let devices = await store.listDevices();
      const f = arg.toLowerCase();
      if (f) {
        const office = offices.find((o) => o.id.toLowerCase() === f || o.name.toLowerCase() === f || `office ${o.id}`.toLowerCase() === f);
        devices = devices.filter((d) => {
          if (f === 'android' || f === 'ios') return d.platform === f;
          if (f === 'free' || f === 'available') return !d.holder_id && !d.lost_at && !d.maintenance;
          if (f === 'taken' || f === 'busy') return !!d.holder_id;
          if (office) return d.office === office.id || (!d.office && d.last_office === office.id);
          return `${d.name} ${d.model ?? ''}`.toLowerCase().includes(f);
        });
      }
      if (devices.length === 0) {
        return { text: f ? `No devices match “${arg}”.` : 'No devices enrolled yet. Install the DeviceTrack app on a test phone to add it.' };
      }
      const free = devices.filter((d) => !d.holder_id).length;
      return { text: `${b(`${devices.length} device(s)`)} · ${free} free\n${devices.map(line).join('\n')}` };
    }

    case 'help':
      return { text: helpText(fmt) };

    case 'mine': {
      const mine = await store.devicesHeldBy(userId);
      return { text: mine.length ? `You have:\n${mine.map(line).join('\n')}` : "You don't have any devices checked out." };
    }

    case 'take':
    case 'checkout':
    case 'grab': {
      const { device, error } = await pick(arg, 'take');
      if (error) return { text: error };
      const user = await ctx.resolveUser(userId);
      const res = await service.checkout(device.id, user.id, 'chat');
      if (res.already) return { text: `${b(deviceLabel(device))} is already under your name.` };
      const from = res.previous ? ` (it was under ${res.previous.name}; they've been told)` : '';
      return { text: `✅ ${b(deviceLabel(device))} is now under your name${from}. Location: ${locationText(res.device, offices)}.` };
    }

    case 'return':
    case 'release':
    case 'giveback': {
      let device;
      if (!arg) {
        const mine = await store.devicesHeldBy(userId);
        if (mine.length === 0) return { text: "You don't have any devices checked out." };
        if (mine.length > 1) return { text: `You have ${mine.length} devices. Which one?\n${mine.map(line).join('\n')}` };
        device = mine[0];
      } else {
        const r = await pick(arg, 'return');
        if (r.error) return { text: r.error };
        device = r.device;
      }
      if (!device.holder_id) return { text: `${b(deviceLabel(device))} isn't checked out.` };
      await ctx.resolveUser(userId);
      await service.giveBack(device.id, { reason: 'returned', byUserId: userId, via: 'chat' });
      const note = device.holder_id !== userId ? ` It was under ${device.holder_name}; they've been told.` : '';
      return { text: `↩️ ${b(deviceLabel(device))} is marked as returned.${note}` };
    }

    case 'request':
    case 'ask':
    case 'need': {
      const { device, error } = await pick(arg, 'request');
      if (error) return { text: error };
      if (!device.holder_id) {
        return { text: `${b(deviceLabel(device))} is free (${locationText(device, offices)}). Grab it, or run \`/device take #${device.id}\`.` };
      }
      if (device.holder_id === userId) return { text: `You already have ${b(deviceLabel(device))}.` };
      const me = await ctx.resolveUser(userId);
      await ctx.dm(device.holder_id, `🙋 ${fmt.mention(me)} needs ${b(deviceLabel(device))}. Can you hand it over?`, handoverButtons(device, userId));
      const holder = { id: device.holder_id, name: device.holder_name, handle: device.holder_handle };
      return { text: `📨 Asked ${fmt.mention(holder)} to hand over ${b(deviceLabel(device))}. You'll get a message when they do.` };
    }

    case 'rename': {
      const m = arg.match(/^#?(\d+)\s+(.+)$/);
      if (!m) return { text: 'Usage: `/device rename #3 New name`' };
      const device = await store.getDevice(Number(m[1]));
      if (!device) return { text: `No device #${m[1]}.` };
      const name = m[2].trim();
      if (name.length > MAX.deviceName) return { text: `Device names can be up to ${MAX.deviceName} characters.` };
      await store.renameDevice(device.id, name);
      service.changed();
      return { text: `✏️ #${device.id} renamed from “${device.name}” to “${name}”.` };
    }

    case 'remove':
    case 'delete': {
      if (!ctx.adminUsers?.includes(userId)) return { text: 'Only DeviceTrack admins can remove devices, on the dashboard (or here, if they are in ADMIN_USERS).' };
      const m = arg.match(/^#?(\d+)$/);
      if (!m) return { text: 'Usage: `/device remove #3` (removes the device and its history)' };
      const device = await store.getDevice(Number(m[1]));
      if (!device) return { text: `No device #${m[1]}.` };
      await service.mdm.removing(device.id);
      await store.logEvent({ action: 'removed', device, userName: device.holder_name ?? null, actor: `chat: ${(await ctx.resolveUser(userId))?.name ?? userId}`, detail: deviceLabel(device) });
      await store.deleteDevice(device.id);
      service.ring.poke(device.id);
      service.changed();
      return { text: `🗑️ Removed ${b(deviceLabel(device))}. If the app is still on the phone it will ask to enroll again.` };
    }

    case 'sync': {
      const count = await ctx.syncUsers();
      return { text: `🔄 Developer list updated: ${count} people.` };
    }

    case 'where':
    case 'find':
    case 'who':
      return where(arg);

    default:
      return where(raw);
  }
}

/**
 * Button clicks. Returns { text } to replace the clicked message's text.
 */
export async function handleAction(action, value, userId, ctx) {
  const { store, service } = ctx;
  const fmt = service.fmt;
  const b = fmt.b;
  const [idRaw, other] = String(value || '').split(':');
  const deviceId = Number(idRaw);
  const device = await store.getDevice(deviceId);
  if (!device) return { text: 'That device no longer exists.' };
  const label = b(deviceLabel(device));

  switch (action) {
    case 'dt_take': {
      const user = await ctx.resolveUser(userId);
      await service.checkout(deviceId, user.id, 'chat');
      return { text: `✅ ${label} is now under your name.` };
    }
    case 'dt_return': {
      if (!device.holder_id) return { text: `${label} is already returned.` };
      await ctx.resolveUser(userId);
      await service.giveBack(deviceId, { reason: 'returned', byUserId: userId, via: 'chat' });
      return { text: `↩️ ${label} is marked as returned. Thanks!` };
    }
    case 'dt_keep': {
      if (device.session_id && device.holder_id === userId) await store.markReminded(device.session_id);
      return { text: `👍 Okay, ${label} stays under your name. I'll check again tomorrow.` };
    }
    case 'dt_request': {
      if (!device.holder_id) return { text: `${label} is free now.` };
      const me = await ctx.resolveUser(userId);
      await ctx.dm(device.holder_id, `🙋 ${fmt.mention(me)} needs ${label}. Can you hand it over?`, handoverButtons(device, userId));
      return { text: `📨 Asked ${device.holder_name} to hand over ${label}.` };
    }
    case 'dt_handover': {
      if (device.holder_id !== userId) return { text: `${label} isn't under your name any more.` };
      const requester = await ctx.resolveUser(other);
      const me = await ctx.resolveUser(userId);
      await service.checkout(deviceId, requester.id, 'handover');
      await ctx.dm(requester.id, `🎉 ${fmt.mention(me)} handed you ${label}. It's now under your name.`);
      return { text: `✅ ${label} handed over to ${fmt.mention(requester)}.` };
    }
    case 'dt_decline': {
      const me = await ctx.resolveUser(userId);
      await ctx.dm(other, `⏳ ${fmt.mention(me)} still needs ${label} for now.`);
      return { text: `Okay. I told them you still need ${label}.` };
    }
    default:
      throw new UserError(`Unknown action ${action}`);
  }
}
