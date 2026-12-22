// Sets up Mattermost for DeviceTrack in one go, using an admin login:
//   - a "devicetrack" bot account and an access token for it
//   - ~device-log and ~device-dashboard channels with the bot in them
//   - the /device slash command
// and writes the resulting IDs/tokens into the deploy .env file.
// Safe to run again (it reuses what exists and issues fresh tokens).
//
// Run from the deploy folder:
//   docker compose run --rm -it -v ./.env:/deploy/.env devicetrack node scripts/mattermost-setup.js
import fs from 'node:fs';
import readline from 'node:readline';

const MM = (process.env.MATTERMOST_URL || 'http://mattermost:8065').replace(/\/+$/, '');
const COMMAND_URL = process.env.DEVICETRACK_INTERNAL_URL || 'http://devicetrack:3000';
const ENV_FILE = process.env.ENV_FILE || '/deploy/.env';

// ---------- small helpers ----------

function ask(question, { hidden = false } = {}) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  if (hidden) {
    rl._writeToOutput = (s) => { if (s.includes(question)) rl.output.write(s); };
  }
  return new Promise((resolve) => rl.question(question, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a.trim()); }));
}

let authToken = '';
async function api(method, path, body, { allow404 = false } = {}) {
  const res = await fetch(`${MM}/api/v4${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(authToken ? { authorization: `Bearer ${authToken}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (allow404 && res.status === 404) return null;
  const text = await res.text();
  const data = text ? JSON.parse(text) : null;
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status}: ${data?.message ?? text}`);
  return { data, headers: res.headers };
}

function updateEnvFile(file, values) {
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    text = re.test(text) ? text.replace(re, line) : `${text.replace(/\n?$/, '\n')}${line}\n`;
  }
  fs.writeFileSync(file, text);
}

const step = (s) => console.log(`\n▸ ${s}`);

// ---------- main ----------

async function main() {
  step(`Waiting for Mattermost at ${MM}`);
  for (let i = 0; ; i++) {
    try {
      const r = await fetch(`${MM}/api/v4/system/ping`);
      if (r.ok) break;
    } catch { /* not up yet */ }
    if (i > 90) throw new Error('Mattermost did not start. Check: docker compose logs mattermost');
    await new Promise((r) => setTimeout(r, 2000));
  }

  step('Log in with the Mattermost admin account you created in the browser');
  const login = process.env.MM_ADMIN_LOGIN || (await ask('Admin email or username: '));
  const password = process.env.MM_ADMIN_PASSWORD || (await ask('Password (not shown): ', { hidden: true }));
  const { data: me, headers } = await api('POST', '/users/login', { login_id: login, password });
  authToken = headers.get('token');
  if (!me.roles.includes('system_admin')) throw new Error(`${me.username} is not a system admin. Log in with the first account created on this server.`);

  step('Choosing the team');
  const { data: teams } = await api('GET', `/users/${me.id}/teams`);
  if (!teams.length) throw new Error('You are not in any team yet. Create a team in Mattermost first, then run this again.');
  let team = teams[0];
  if (teams.length > 1) {
    teams.forEach((t, i) => console.log(`  ${i + 1}. ${t.display_name}`));
    const pick = Number(process.env.MM_TEAM_NUMBER || (await ask(`Which team should use /device? [1-${teams.length}]: `)));
    team = teams[pick - 1] ?? teams[0];
  }
  console.log(`  Team: ${team.display_name}`);

  step('Bot account "devicetrack"');
  const { data: bots } = await api('GET', '/bots?include_deleted=true&per_page=200');
  let bot = bots.find((b) => b.username === 'devicetrack');
  if (!bot) {
    bot = (await api('POST', '/bots', {
      username: 'devicetrack', display_name: 'DeviceTrack', description: 'Who has which test phone',
    })).data;
    console.log('  created');
  } else {
    if (bot.delete_at) await api('POST', `/bots/${bot.user_id}/enable`);
    console.log('  already exists');
  }
  const { data: tok } = await api('POST', `/users/${bot.user_id}/tokens`, { description: `DeviceTrack server (${new Date().toISOString().slice(0, 10)})` });
  await api('POST', `/teams/${team.id}/members`, { team_id: team.id, user_id: bot.user_id });

  step('Channels ~device-log and ~device-dashboard');
  const channels = {};
  for (const [name, display, purpose] of [
    ['device-log', 'Device log', 'Every test phone check-out, return and move (DeviceTrack)'],
    ['device-dashboard', 'Device dashboard', 'Live list of all test phones: who has each one, and where (DeviceTrack)'],
  ]) {
    let ch = (await api('GET', `/teams/${team.id}/channels/name/${name}?include_deleted=true`, undefined, { allow404: true }))?.data;
    if (ch?.delete_at) {
      ch = (await api('POST', `/channels/${ch.id}/restore`)).data;
    }
    if (!ch) {
      ch = (await api('POST', '/channels', { team_id: team.id, name, display_name: display, purpose, type: 'O' })).data;
      console.log(`  created ~${name}`);
    } else {
      console.log(`  ~${name} already exists`);
    }
    await api('POST', `/channels/${ch.id}/members`, { user_id: bot.user_id });
    channels[name] = ch.id;
  }

  step('Slash command /device');
  const { data: commands } = await api('GET', `/commands?team_id=${team.id}&custom_only=true`);
  for (const old of commands.filter((c) => c.trigger === 'device')) await api('DELETE', `/commands/${old.id}`);
  const { data: command } = await api('POST', '/commands', {
    team_id: team.id,
    trigger: 'device',
    method: 'P',
    url: `${COMMAND_URL}/mattermost/command`,
    display_name: 'DeviceTrack',
    description: 'Find, take or return a test phone',
    username: 'DeviceTrack',
    auto_complete: true,
    auto_complete_desc: 'Find, take or return a test phone',
    auto_complete_hint: '[list | pixel 7 | take pixel 7 | return | mine | request pixel 7 | help]',
  });

  step(`Saving to ${ENV_FILE}`);
  updateEnvFile(ENV_FILE, {
    MATTERMOST_BOT_TOKEN: tok.token,
    MATTERMOST_SLASH_TOKEN: command.token,
    MATTERMOST_TEAM_ID: team.id,
    MATTERMOST_LOG_CHANNEL: channels['device-log'],
    MATTERMOST_DASHBOARD_CHANNEL: channels['device-dashboard'],
  });

  await api('POST', '/users/logout').catch(() => {});
  console.log('\n✅ Mattermost is set up. Now restart DeviceTrack so it picks up the new settings:\n');
  console.log('   docker compose up -d devicetrack\n');
}

main().catch((e) => {
  console.error(`\n❌ ${e.message}`);
  process.exit(1);
});
