// Database: real Postgres when DATABASE_URL is a postgres:// URL,
// otherwise embedded Postgres (PGlite) stored in a folder, or in memory for tests.

const SCHEMA = `
create table if not exists users (
  chat_id    text primary key,              -- Slack or Mattermost user ID
  name       text not null,
  handle     text,                          -- username, used for @mentions
  active     boolean not null default true,
  updated_at timestamptz not null default now()
);

create table if not exists devices (
  id               serial primary key,
  name             text not null,
  platform         text not null,           -- 'android' | 'ios'
  model            text,
  manufacturer     text,
  os_version       text,
  hardware_id      text unique,             -- stable per phone, so a reinstall re-uses the same record
  token_hash       text not null unique,
  office           text,                    -- office the phone is in right now (null = not on an office network)
  last_office      text,                    -- last office it was seen in
  last_seen        timestamptz,
  last_ip          text,
  battery          integer,
  charging         boolean,
  last_unlock_at   timestamptz,
  push_token       text,
  push_env         text,
  last_push_at     timestamptz,
  missing_notified boolean not null default false,
  created_at       timestamptz not null default now()
);

create table if not exists sessions (
  id               serial primary key,
  device_id        integer not null references devices(id) on delete cascade,
  user_id          text not null references users(chat_id),
  office           text,
  started_at       timestamptz not null default now(),
  ended_at         timestamptz,
  end_reason       text,
  last_reminded_at timestamptz
);

-- Small key/value store (e.g. the ID of the live dashboard post).
create table if not exists kv (
  key   text primary key,
  value text not null
);

create unique index if not exists sessions_one_open on sessions(device_id) where ended_at is null;
create index if not exists sessions_user_open on sessions(user_id) where ended_at is null;

-- Added for the web dashboard (safe to run on an existing database).
alter table users   add column if not exists source      text not null default 'chat';    -- 'chat' (synced) | 'manual' (dashboard / DEVELOPERS)
alter table devices add column if not exists asset_tag   text;                            -- e.g. MOB-001
alter table devices add column if not exists notes       text;
alter table devices add column if not exists maintenance boolean not null default false; -- can't be checked out
alter table devices add column if not exists tracked     boolean not null default true;  -- false = added by hand, no app installed
alter table devices add column if not exists return_office text;                          -- office picked on the phone at check-out or return; used until office Wi-Fi is seen
alter table users   add column if not exists office      text;                            -- office picked at their last check-in; preselected next time

-- Our own MDM (iPhone and iPad). See mdm.js.
alter table devices add column if not exists mdm_id          text unique;                   -- its id in NanoMDM; null = not managed
alter table devices add column if not exists mdm_since       timestamptz;
alter table devices add column if not exists mdm_supervised  boolean;
alter table devices add column if not exists mdm_setup       text;                          -- 'sent' | 'ok' | 'failed': may the app lock itself?
alter table devices add column if not exists mdm_setup_at    timestamptz;
alter table devices add column if not exists mdm_want        boolean not null default false; -- should the server's lock be on?
alter table devices add column if not exists mdm_sent        boolean;                       -- what was last sent
alter table devices add column if not exists mdm_command     text;                          -- waiting for the answer to this
alter table devices add column if not exists mdm_sent_at     timestamptz;
alter table devices add column if not exists mdm_locked      boolean not null default false; -- the server's lock is on (confirmed)
alter table devices add column if not exists mdm_self_locked boolean not null default false; -- the app locked itself
alter table devices add column if not exists mdm_open        boolean not null default false; -- unlocked on the dashboard, until the next check-in
alter table devices add column if not exists mdm_error       text;
alter table devices add column if not exists mdm_apple       boolean not null default false; -- lock turned on, managed by Apple Business (apple-business.js)

-- Ring phone, and Wi-Fi after a return (Android). See ring.js.
alter table devices add column if not exists ring_id     text;
alter table devices add column if not exists ring_status text;                            -- waiting | ringing | found | timeout | stopped
alter table devices add column if not exists ring_at     timestamptz;
alter table devices add column if not exists ring_ready  boolean not null default false; -- its app version can ring
alter table devices add column if not exists wifi_off    boolean not null default false; -- the phone turns Wi-Fi off after a return

-- Location tracking: the session, and the last place the phone sent. See locate.js.
alter table devices add column if not exists loc_ready    boolean not null default false; -- its app version can do it
alter table devices add column if not exists loc_id       text;
alter table devices add column if not exists loc_status   text;        -- waiting | active | done | failed
alter table devices add column if not exists loc_problem  text;        -- what stopped the last try: off | denied | failed
alter table devices add column if not exists loc_tried_at timestamptz;
update devices set loc_status = null where loc_status in ('off', 'denied'); -- from before requests stayed open
alter table devices add column if not exists loc_asked_at timestamptz;
alter table devices add column if not exists loc_by       text;
alter table devices add column if not exists loc_started_at timestamptz; -- the phone's first answer in this session
alter table devices add column if not exists loc_ended_at   timestamptz;
alter table devices add column if not exists loc_noted      text;        -- problems the admins were told about in this session
alter table devices add column if not exists loc_lat      double precision;
alter table devices add column if not exists loc_lng      double precision;
alter table devices add column if not exists loc_accuracy double precision; -- metres
alter table devices add column if not exists loc_at       timestamptz;
alter table devices add column if not exists loc_bssid    text;        -- the Wi-Fi access point it was on
alter table devices add column if not exists loc_ssid     text;
alter table devices add column if not exists loc_wifi_at  timestamptz;
-- Names given to access points, e.g. "Office 305, meeting room".
create table if not exists wifi_points (
  bssid text primary key,
  name  text not null
);

-- Projects: what a phone is used for. Optional at check-in; the last one is remembered per developer.
create table if not exists projects (
  id         serial primary key,
  name       text not null,
  archived   boolean not null default false, -- no longer offered; its history stays
  created_at timestamptz not null default now()
);
create unique index if not exists projects_name on projects(lower(name));
create table if not exists project_members (
  project_id integer not null references projects(id) on delete cascade,
  user_id    text not null references users(chat_id) on delete cascade,
  primary key (project_id, user_id)
);
alter table users    add column if not exists project_id integer references projects(id); -- last one they picked
alter table sessions add column if not exists project_id integer references projects(id);
alter table sessions add column if not exists via        text;                            -- app | dashboard | chat | handover

-- What each phone says about itself with every request (see info.js), and being offline or lost.
alter table devices add column if not exists app_version   text;
alter table devices add column if not exists sync_pending  integer not null default 0; -- check-ins and returns it still has to send
alter table devices add column if not exists synced_at     timestamptz;                -- last one received
alter table devices add column if not exists protection    text;                       -- owner | admin | none: can the app be uninstalled?
alter table devices add column if not exists wifi_state    text;                       -- connected | on | off | not_connected
alter table devices add column if not exists mobile_state  text;                       -- mobile data: on | off | airplane | no_sim
alter table devices add column if not exists wifi_at       timestamptz;
alter table devices add column if not exists offline_noted boolean not null default false;
alter table devices add column if not exists lost_at       timestamptz;                -- marked lost on the dashboard

-- Wi-Fi on/off from the dashboard (Android). See wifi.js.
alter table devices add column if not exists wifi_ready      boolean not null default false;
alter table devices add column if not exists wifi_cmd_id     text;
alter table devices add column if not exists wifi_cmd_on     boolean;
alter table devices add column if not exists wifi_cmd_status text;                     -- waiting | accepted | done | failed
alter table devices add column if not exists wifi_cmd_at     timestamptz;

-- Check-ins and returns already received, so one that is sent twice counts once.
create table if not exists phone_actions (
  device_id integer not null references devices(id) on delete cascade,
  action_id text not null,
  at        timestamptz not null default now(),
  primary key (device_id, action_id)
);

-- People who sign in to the dashboard. See auth.js.
create table if not exists dashboard_accounts (
  id            serial primary key,
  username      text not null,
  name          text not null,
  password_hash text not null,
  role          text not null,               -- admin | developer
  active        boolean not null default true,
  created_at    timestamptz not null default now()
);
create unique index if not exists dashboard_accounts_username on dashboard_accounts(lower(username));
create table if not exists dashboard_sessions (
  token_hash text primary key,
  account_id integer references dashboard_accounts(id) on delete cascade, -- null: signed in with the shared password
  name       text not null,
  expires_at timestamptz not null
);

-- Everything that happened, for the dashboard's activity log.
create table if not exists events (
  id          serial primary key,
  at          timestamptz not null default now(),
  action      text not null,      -- checkout | return | auto_return | moved | enrolled | added | edited | removed | developer | mdm | ring | location
                                  -- | project | wifi | lost | offline | conflict | account
  device_id   integer,            -- no foreign key: the log outlives removed devices
  device_name text,
  user_name   text,               -- developer the event is about
  actor       text,               -- who did it (developer name, 'phone', 'rule', 'dashboard: Jay', ...)
  detail      text
);
create index if not exists events_at on events(at desc);
create index if not exists events_device on events(device_id, at desc);
update users set source = 'manual' where chat_id like 'dev-%' and source = 'chat';
`;

export async function createDb(url) {
  let db;
  if (/^postgres(ql)?:\/\//.test(url || '')) {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url, max: 5 });
    db = {
      query: async (sql, params = []) => (await pool.query(sql, params)).rows,
      exec: async (sql) => { await pool.query(sql); },
      close: () => pool.end(),
    };
  } else {
    const { PGlite } = await import('@electric-sql/pglite');
    const dir = url && url.startsWith('pglite:') ? url.slice('pglite:'.length) : undefined;
    const onDisk = dir && dir !== 'memory';
    if (onDisk) (await import('node:fs')).mkdirSync(dir, { recursive: true }); // PGlite won't create parent folders
    const pg = onDisk ? new PGlite(dir) : new PGlite();
    db = {
      query: async (sql, params = []) => (await pg.query(sql, params)).rows,
      exec: async (sql) => { await pg.exec(sql); },
      close: () => pg.close(),
    };
  }
  await db.exec(SCHEMA);
  return db;
}
