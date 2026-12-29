// Data access. Every function here is a thin wrapper over SQL; business rules live in service.js.
import crypto from 'node:crypto';

export const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const DEVICE_SELECT = `
  select d.id, d.name, d.platform, d.model, d.manufacturer, d.os_version, d.office, d.last_office,
         d.last_seen, d.last_ip, d.battery, d.charging, d.last_unlock_at, d.push_token, d.push_env,
         d.last_push_at, d.missing_notified, d.created_at, d.asset_tag, d.notes, d.maintenance, d.tracked,
         d.mdm_id, d.mdm_since, d.mdm_supervised, d.mdm_setup, d.mdm_setup_at, d.mdm_want, d.mdm_sent, d.mdm_command,
         d.mdm_sent_at, d.mdm_locked, d.mdm_self_locked, d.mdm_open, d.mdm_error, d.mdm_apple,
         d.ring_id, d.ring_status, d.ring_at, d.ring_ready, d.wifi_off,
         d.loc_ready, d.loc_id, d.loc_status, d.loc_problem, d.loc_tried_at, d.loc_asked_at, d.loc_by, d.loc_lat, d.loc_lng, d.loc_accuracy, d.loc_at,
         d.loc_bssid, d.loc_ssid, d.loc_wifi_at, w.name as loc_point,
         s.id as session_id, s.user_id as holder_id, u.name as holder_name, u.handle as holder_handle,
         s.started_at as held_since, s.last_reminded_at
    from devices d
    left join sessions s on s.device_id = d.id and s.ended_at is null
    left join users u on u.chat_id = s.user_id
    left join wifi_points w on w.bssid = d.loc_bssid`;

const MDM_FIELDS = new Set(['mdm_supervised', 'mdm_setup', 'mdm_setup_at', 'mdm_want', 'mdm_sent', 'mdm_command', 'mdm_sent_at',
  'mdm_locked', 'mdm_self_locked', 'mdm_open', 'mdm_error', 'mdm_apple']);

export function createStore(db) {
  const one = async (sql, params) => (await db.query(sql, params))[0] ?? null;

  const store = {
    // ---------- devices ----------
    async enrollDevice({ name, platform, model, manufacturer, osVersion, hardwareId }, now = new Date()) {
      const token = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashToken(token);
      let row = null;
      if (hardwareId) {
        // Same phone enrolling again (app reinstalled): keep its record and history, issue a new token.
        row = await one(
          `update devices set token_hash = $2, platform = $3, model = $4, manufacturer = $5, os_version = $6,
                  last_seen = $7, missing_notified = false
            where hardware_id = $1 returning id`,
          [hardwareId, tokenHash, platform, model ?? null, manufacturer ?? null, osVersion ?? null, now],
        );
      }
      if (!row) {
        row = await one(
          `insert into devices (name, platform, model, manufacturer, os_version, hardware_id, token_hash, last_seen)
           values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
          [name, platform, model ?? null, manufacturer ?? null, osVersion ?? null, hardwareId || null, tokenHash, now],
        );
      }
      return { device: await store.getDevice(row.id), token };
    },

    async deviceByToken(token) {
      if (!token) return null;
      return one(`${DEVICE_SELECT} where d.token_hash = $1`, [hashToken(token)]);
    },

    getDevice: (id) => one(`${DEVICE_SELECT} where d.id = $1`, [id]),

    listDevices: () => db.query(`${DEVICE_SELECT} order by lower(d.name), d.id`),

    /** Find devices by "#12", "12", or a piece of the name/model ("pixel 7", "iphone"). */
    async findDevices(query) {
      const q = String(query || '').trim();
      if (!q) return [];
      const idMatch = q.match(/^#?(\d+)$/);
      if (idMatch) {
        const d = await store.getDevice(Number(idMatch[1]));
        if (d) return [d];
      }
      const words = q.toLowerCase().split(/\s+/).filter(Boolean);
      const all = await store.listDevices();
      const matches = all.filter((d) => {
        const hay = `${d.name} ${d.model ?? ''} ${d.manufacturer ?? ''} ${d.platform}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      });
      // An exact name match wins over partial matches ("Pixel 7" vs "Pixel 7 Pro").
      const exact = matches.filter((d) => d.name.toLowerCase() === q.toLowerCase());
      return exact.length === 1 ? exact : matches;
    },

    devicesHeldBy: (userId) => db.query(`${DEVICE_SELECT} where s.user_id = $1 order by lower(d.name)`, [userId]),

    async touchDevice(id, { office, ip, battery, charging, unlock }, now = new Date()) {
      await db.query(
        `update devices
            set last_seen = $2, last_ip = $3,
                -- Office Wi-Fi wins. Without it, the phone stays in the office picked at check-out or return.
                office = coalesce($4, return_office),
                return_office = case when $4 is null then return_office end,
                last_office = coalesce($4, last_office),
                battery = coalesce($5, battery), charging = coalesce($6, charging),
                last_unlock_at = case when $7 then $2 else last_unlock_at end,
                missing_notified = false
          where id = $1`,
        [id, now, ip ?? null, office ?? null, Number.isInteger(battery) ? battery : null,
          typeof charging === 'boolean' ? charging : null, unlock === true],
      );
    },

    /** A device without the app (e.g. an iPhone you track by hand). It never reports, so it never goes "missing". */
    async addManualDevice({ name, platform, model, manufacturer, osVersion, office, assetTag, notes }, now = new Date()) {
      const row = await one(
        `insert into devices (name, platform, model, manufacturer, os_version, token_hash, last_office, asset_tag, notes, tracked, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10) returning id`,
        [name, platform, model || null, manufacturer || null, osVersion || null,
          hashToken(crypto.randomBytes(32).toString('hex')), office || null, assetTag || null, notes || null, now],
      );
      return store.getDevice(row.id);
    },

    /** Dashboard edits. Only the given fields change. Office can only be set for devices without the app. */
    async updateDevice(id, { name, assetTag, notes, maintenance, model, osVersion, office, wifiOff }) {
      await db.query(
        `update devices set
            name        = coalesce($2, name),
            asset_tag   = case when $3::boolean then $4 else asset_tag end,
            notes       = case when $5::boolean then $6 else notes end,
            maintenance = coalesce($7, maintenance),
            model       = case when $8::boolean then $9 else model end,
            os_version  = case when $10::boolean then $11 else os_version end,
            last_office = case when $12::boolean and not tracked then $13 else last_office end,
            wifi_off    = coalesce($14, wifi_off)
          where id = $1`,
        [id, name || null,
          assetTag !== undefined, assetTag || null,
          notes !== undefined, notes || null,
          typeof maintenance === 'boolean' ? maintenance : null,
          model !== undefined, model || null,
          osVersion !== undefined, osVersion || null,
          office !== undefined, office || null,
          typeof wifiOff === 'boolean' ? wifiOff : null],
      );
      return store.getDevice(id);
    },

    renameDevice: (id, name) => db.query('update devices set name = $2 where id = $1', [id, name]),
    deleteDevice: (id) => db.query('delete from devices where id = $1', [id]),
    setPushToken: (id, token, env) =>
      db.query('update devices set push_token = $2, push_env = $3 where id = $1', [id, token, env]),
    markPushed: (id, now = new Date()) => db.query('update devices set last_push_at = $2 where id = $1', [id, now]),
    markMissingNotified: (id) => db.query('update devices set missing_notified = true where id = $1', [id]),

    // ---------- ring ----------
    setRing: (id, { ringId, status, at }) =>
      db.query('update devices set ring_id = $2, ring_status = $3, ring_at = $4 where id = $1', [id, ringId, status, at]),
    setRingStatus: (id, ringId, status, at) =>
      db.query('update devices set ring_status = $3, ring_at = $4 where id = $1 and ring_id = $2', [id, ringId, status, at]),
    setRingReady: (id) => db.query('update devices set ring_ready = true where id = $1', [id]),

    // ---------- location ----------
    setLocateReady: (id) => db.query('update devices set loc_ready = true where id = $1', [id]),
    askLocation: (id, { locId, by, at }) =>
      db.query(`update devices set loc_id = $2, loc_status = 'waiting', loc_problem = null, loc_tried_at = null, loc_by = $3, loc_asked_at = $4 where id = $1`, [id, locId, by, at]),
    cancelLocation: (id) => db.query(`update devices set loc_status = null where id = $1 and loc_status = 'waiting'`, [id]),
    /** With a problem the request stays open. Keeps the previous place when there's no new one. */
    async saveLocation(id, { problem, place, wifi, at }) {
      await db.query('update devices set loc_status = $2, loc_problem = $3, loc_tried_at = $4 where id = $1',
        [id, problem ? 'waiting' : 'done', problem, at]);
      if (place) {
        await db.query('update devices set loc_lat = $2, loc_lng = $3, loc_accuracy = $4, loc_at = $5 where id = $1',
          [id, place.lat, place.lng, place.accuracy, place.at]);
      }
      if (place || wifi) {
        await db.query('update devices set loc_bssid = $2, loc_ssid = $3, loc_wifi_at = $4 where id = $1',
          [id, wifi?.bssid ?? null, wifi?.ssid ?? null, wifi?.at ?? null]);
      }
    },
    nameWifiPoint: (bssid, name) => (name
      ? db.query('insert into wifi_points (bssid, name) values ($1, $2) on conflict (bssid) do update set name = excluded.name', [bssid, name])
      : db.query('delete from wifi_points where bssid = $1', [bssid])),

    // ---------- MDM ----------
    deviceByMdm: (mdmId) => one(`${DEVICE_SELECT} where d.mdm_id = $1`, [mdmId]),
    mdmDevices: () => db.query('select id from devices where mdm_id is not null order by id'),
    async setMdm(id, fields) {
      const keys = Object.keys(fields);
      if (!keys.every((k) => MDM_FIELDS.has(k))) throw new Error(`Unknown MDM field in ${keys}`);
      await db.query(`update devices set ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} where id = $1`, [id, ...keys.map((k) => fields[k])]);
    },
    /** Joined (again) or left: start from nothing. The same phone may have been another record before. */
    async linkMdm(id, mdmId, now) {
      const clean = `mdm_supervised = null, mdm_setup = null, mdm_setup_at = null, mdm_want = false, mdm_sent = null, mdm_command = null,
        mdm_sent_at = null, mdm_locked = false, mdm_self_locked = false, mdm_open = false, mdm_error = null`;
      if (mdmId) await db.query(`update devices set mdm_id = null, mdm_since = null, ${clean} where mdm_id = $1 and id <> $2`, [mdmId, id]);
      await db.query(`update devices set mdm_id = $2, mdm_since = $3, ${clean} where id = $1`, [id, mdmId, now]);
    },

    // ---------- sessions ----------
    async endSession(deviceId, reason, now = new Date()) {
      return one(
        `update sessions set ended_at = $2, end_reason = $3
          where device_id = $1 and ended_at is null returning *`,
        [deviceId, now, reason],
      );
    },

    /** The office picked on the phone: "I'm in X" at check-out, "I left it in X" at return. */
    setPickedOffice: (deviceId, office) =>
      db.query('update devices set return_office = $2, office = $2, last_office = $2 where id = $1', [deviceId, office]),

    /** Who had it before it was returned (null if they were turned off since). */
    lastHolderId: async (deviceId) =>
      (await one(`select case when u.active then u.chat_id end as id from sessions s join users u on u.chat_id = s.user_id
                   where s.device_id = $1 and s.ended_at is not null order by s.ended_at desc, s.id desc limit 1`, [deviceId]))?.id ?? null,

    /** When it was last checked out or returned. */
    lastSessionChange: async (deviceId) =>
      (await one('select max(greatest(started_at, coalesce(ended_at, started_at))) as at from sessions where device_id = $1', [deviceId]))?.at ?? null,

    async startSession(deviceId, userId, office, now = new Date()) {
      await db.query('update devices set return_office = null where id = $1', [deviceId]);
      return one(
        `insert into sessions (device_id, user_id, office, started_at) values ($1, $2, $3, $4) returning *`,
        [deviceId, userId, office ?? null, now],
      );
    },

    /** Remembered from their last check-in, and preselected at the next one. */
    setUserOffice: (userId, office) => db.query('update users set office = $2 where chat_id = $1', [userId, office]),

    markReminded: (sessionId, now = new Date()) =>
      db.query('update sessions set last_reminded_at = $2 where id = $1', [sessionId, now]),

    // ---------- users (developers, synced from Slack / Mattermost) ----------
    async upsertUser({ id, name, handle }, now = new Date()) {
      await db.query(
        `insert into users (chat_id, name, handle, active, updated_at) values ($1, $2, $3, true, $4)
         on conflict (chat_id) do update set name = excluded.name, handle = excluded.handle, updated_at = excluded.updated_at`,
        [id, name, handle ?? null, now],
      );
    },

    /** Replace the developer list: upsert these, mark everyone else inactive (history is kept). */
    async replaceUsers(users, now = new Date()) {
      for (const u of users) {
        await db.query(
          `insert into users (chat_id, name, handle, active, updated_at) values ($1, $2, $3, true, $4)
           on conflict (chat_id) do update set name = excluded.name, handle = excluded.handle, active = true,
               updated_at = excluded.updated_at`,
          [u.id, u.name, u.handle ?? null, now],
        );
      }
      const ids = users.map((u) => u.id);
      await db.query(`update users set active = false where source = 'chat' and not (chat_id = any($1::text[]))`, [ids]);
    },

    /** Case-insensitive exact name match; active developers first. */
    findUserByName: (name) =>
      one(`select chat_id as id, name, active from users where lower(trim(name)) = lower(trim($1))
           order by active desc, updated_at desc limit 1`, [name]),
    /** Developers added by hand (dashboard or DEVELOPERS). Existing ones are left as they are. */
    async addManualUser(name, now = new Date()) {
      const base = `dev-${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x'}`.slice(0, 60);
      for (let i = 1; ; i++) {
        const id = i === 1 ? base : `${base}-${i}`;
        const row = await one(
          `insert into users (chat_id, name, active, source, updated_at) values ($1, $2, true, 'manual', $3)
           on conflict (chat_id) do nothing returning chat_id as id`, [id, name, now]);
        if (row) return store.getUser(row.id);
      }
    },
    seedManualUsers: async (users, now = new Date()) => {
      for (const u of users) {
        await db.query(
          `insert into users (chat_id, name, active, source, updated_at) values ($1, $2, true, 'manual', $3)
           on conflict (chat_id) do nothing`, [u.id, u.name, now]);
      }
    },
    updateUser: (id, { name, active }) =>
      db.query(
        `update users set name = coalesce($2, name), active = coalesce($3, active), updated_at = now() where chat_id = $1`,
        [id, name || null, typeof active === 'boolean' ? active : null]),
    listAllUsers: () =>
      db.query(`select u.chat_id as id, u.name, u.handle, u.active, u.source,
                       (select count(*)::int from sessions s where s.user_id = u.chat_id and s.ended_at is null) as holding,
                       (select max(s.started_at) from sessions s where s.user_id = u.chat_id) as last_checkout
                  from users u order by u.active desc, lower(u.name)`),

    // ---------- activity log ----------
    logEvent: ({ action, device = null, userName = null, actor = null, detail = null }, now = new Date()) =>
      db.query(
        `insert into events (at, action, device_id, device_name, user_name, actor, detail) values ($1, $2, $3, $4, $5, $6, $7)`,
        [now, action, device?.id ?? null, device?.name ?? null, userName, actor, detail]),
    listEvents: ({ limit = 200, deviceId = null } = {}) =>
      db.query(
        `select id, at, action, device_id, device_name, user_name, actor, detail from events
          where ($2::int is null or device_id = $2) order by at desc, id desc limit $1`,
        [Math.min(Math.max(limit, 1), 1000), deviceId]),

    getUser: (id) => one('select chat_id as id, name, handle, active from users where chat_id = $1', [id]),
    listActiveUsers: () =>
      db.query('select chat_id as id, name, office from users where active order by lower(name)'),

    // ---------- key/value ----------
    getKv: async (key) => (await one('select value from kv where key = $1', [key]))?.value ?? null,
    setKv: (key, value) =>
      db.query('insert into kv (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value', [key, value]),

    // ---------- queries for the background rules ----------
    autoReturnCandidates: (now, hours) =>
      db.query(
        `select d.id, d.platform from devices d
           join sessions s on s.device_id = d.id and s.ended_at is null
          where (
            -- iPhones and iPads can't watch this themselves. They report use, and ask their holder first.
            -- Without any report (older app, tracked by hand) there's nothing to go by.
            (d.platform = 'ios' and d.last_unlock_at is not null)
            or (d.platform = 'android'
            and d.charging is true
            and d.office is not null
            and d.return_office is null -- seen on office Wi-Fi, not just picked: it could be charging at home
            and d.last_seen > $1::timestamptz - interval '30 minutes'))
            and greatest(coalesce(d.last_unlock_at, s.started_at), s.started_at)
                < $1::timestamptz - ($2::float8 * interval '1 hour')`,
        [now, hours],
      ),

    reminderCandidates: (now, hours) =>
      db.query(
        `select d.id from devices d
           join sessions s on s.device_id = d.id and s.ended_at is null
          where s.started_at < $1::timestamptz - ($2::float8 * interval '1 hour')
            and (s.last_reminded_at is null or s.last_reminded_at < $1::timestamptz - interval '24 hours')`,
        [now, hours],
      ),

    missingCandidates: (now, days) =>
      db.query(
        `select id from devices
          where missing_notified = false
            and tracked
            and (last_seen is null or last_seen < $1::timestamptz - ($2::float8 * interval '1 day'))`,
        [now, days],
      ),
  };
  return store;
}
