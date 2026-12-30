// Text formatting shared by the chat bot (Slack or Mattermost), the dashboard and the log channel.
// A "dialect" knows how one chat platform writes bold text, mentions and dates.
import { officeName } from './offices.js';

/** Slack mrkdwn: *bold*, <@U123>, dates rendered in each reader's own time zone. */
export const slackDialect = {
  b: (s) => `*${s}*`,
  mention: (user) => `<@${user.id}>`,
  date: (date) => {
    const d = new Date(date);
    return `<!date^${Math.floor(d.getTime() / 1000)}^{date_short_pretty} {time}|${d.toISOString()}>`;
  },
};

/** Standard Markdown (Mattermost): **bold**, @username, dates in the team's time zone. */
export function markdownDialect(timeZone = 'UTC') {
  const fmt = new Intl.DateTimeFormat('en-GB', { timeZone, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
  const dayKey = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  const time = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hour12: false });
  return {
    b: (s) => `**${s}**`,
    mention: (user) => (user.handle ? `@${user.handle}` : `**${user.name ?? user.id}**`),
    date: (date, now = new Date()) => {
      const d = new Date(date);
      const day = dayKey.format(d);
      if (day === dayKey.format(now)) return `today ${time.format(d)}`;
      if (day === dayKey.format(new Date(now.getTime() - 86400000))) return `yesterday ${time.format(d)}`;
      return fmt.format(d);
    },
  };
}

export const deviceLabel = (d) => `#${d.id} ${d.name}`;

export function deviceSpec(d) {
  const os = d.platform === 'ios' ? 'iOS' : 'Android';
  return d.os_version ? `${os} ${d.os_version}` : os;
}

export function locationText(d, offices) {
  if (d.office) return officeName(offices, d.office);
  // Devices without the app don't report; their office is whatever was set on the dashboard.
  if (d.tracked === false) return d.last_office ? officeName(offices, d.last_office) : 'no office set';
  if (d.last_office) return `away from office (last in ${officeName(offices, d.last_office)})`;
  return 'location unknown';
}

export function isStale(d, missingDays, now = new Date()) {
  if (!d.last_seen) return true;
  return now - new Date(d.last_seen) > missingDays * 24 * 3600 * 1000;
}

export const holderOf = (d) => (d.holder_id ? { id: d.holder_id, name: d.holder_name, handle: d.holder_handle } : null);

/**
 * One line per device, e.g.  *#3 Pixel 7* · Android 14 — 🔴 @rahul · Office B · since today 11:20
 * `mention: false` writes the holder's name instead of a mention (for the shared log channel,
 * so people aren't pinged all day).
 */
export function statusLine(d, { fmt, offices, mention = true, missingDays = 3, now = new Date() }) {
  const head = `${fmt.b(deviceLabel(d))} · ${deviceSpec(d)}`;
  let status;
  const holder = holderOf(d);
  if (d.lost_at) {
    status = `🔎 Lost · ${holder ? `last with ${holder.name} · ` : ''}${locationText(d, offices)}`;
  } else if (holder) {
    const who = mention ? fmt.mention(holder) : fmt.b(holder.name);
    status = `🔴 ${who} · ${locationText(d, offices)} · since ${fmt.date(d.held_since, now)}${d.project_name ? ` · ${d.project_name}` : ''}`;
  } else {
    status = `🟢 Free · ${locationText(d, offices)}`;
  }
  if (isStale(d, missingDays, now)) {
    status += d.last_seen ? ` · ⚠️ no signal since ${fmt.date(d.last_seen, now)}` : ' · ⚠️ never reported';
  }
  return `${head} — ${status}`;
}
