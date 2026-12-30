// Numbers for the dashboard's Reports page, worked out from the check-outs in a period.
const HOUR = 3600 * 1000;
const round = (n, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export async function buildReport(store, { from, to, now = new Date() }) {
  const end = new Date(Math.min(+to, +now));
  const [devices, sessions, offline] = await Promise.all([
    store.listDevices(), store.listSessions({ from, to, limit: 50000 }), store.countEvents('offline', from, to)]);
  const hours = (s) => Math.max(0, Math.min(+(s.ended_at ? new Date(s.ended_at) : now), +end) - Math.max(+new Date(s.started_at), +from)) / HOUR;

  const group = (idOf, nameOf) => {
    const m = new Map();
    for (const s of sessions) {
      const id = idOf(s);
      const g = m.get(id) ?? { id, name: nameOf(s), checkouts: 0, hours: 0, devices: new Set(), people: new Set() };
      g.checkouts += 1; g.hours += hours(s); g.devices.add(s.device_id); g.people.add(s.user_id);
      m.set(id, g);
    }
    return [...m.values()].map((g) => ({ ...g, hours: round(g.hours), devices: g.devices.size, people: g.people.size })).sort((a, b) => b.hours - a.hours);
  };

  const used = new Map(group((s) => s.device_id, (s) => s.device_name).map((g) => [g.id, g]));
  const offlineTimes = new Map(offline.map((o) => [o.device_id, o.n]));
  const month = new Date(+now - 30 * 24 * HOUR);
  const lately = new Set((await store.listSessions({ from: month, to: now, limit: 50000 })).map((s) => s.device_id));
  const byDevice = devices.map((d) => {
    const g = used.get(d.id);
    // A phone added halfway only counts from then.
    const span = Math.max(0, +end - Math.max(+from, +new Date(d.created_at))) / HOUR;
    return { id: d.id, name: d.name, platform: d.platform, checkouts: g?.checkouts ?? 0, hours: g?.hours ?? 0, people: g?.people ?? 0,
      used: span > 0 ? Math.min(100, Math.round(((g?.hours ?? 0) / span) * 100)) : 0,
      offlineTimes: offlineTimes.get(d.id) ?? 0, idle30: new Date(d.created_at) < month && !lately.has(d.id) };
  }).sort((a, b) => b.hours - a.hours || a.name.localeCompare(b.name));

  const finished = sessions.filter((s) => s.ended_at);
  const total = finished.reduce((sum, s) => sum + (new Date(s.ended_at) - new Date(s.started_at)) / HOUR, 0);
  return {
    from, to, checkouts: sessions.length,
    averageHours: finished.length ? round(total / finished.length) : null,
    byDevice,
    byDeveloper: group((s) => s.user_id, (s) => s.user_name),
    byProject: group((s) => s.project_id ?? 0, (s) => s.project_name ?? 'No project'),
  };
}
