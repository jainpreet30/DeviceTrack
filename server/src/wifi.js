// Wi-Fi on or off from the dashboard. Android only: an iPhone app can't switch Wi-Fi, so there only its state is shown.
//
// The phone says "accepted" before it switches Wi-Fi off, because afterwards it may not reach us. Only "done" means it
// happened. Without mobile data it tells us at its next look, about 15 minutes later, when it's on for a moment.
import crypto from 'node:crypto';

export const WIFI_STATES = new Set(['accepted', 'done', 'failed']);

export function createWifi({ store, clock = () => new Date() }) {
  const open = (d) => d.wifi_cmd_status === 'waiting';
  return {
    commands: (d) => ({ wifi: open(d) ? { id: d.wifi_cmd_id, on: d.wifi_cmd_on } : null }),
    view: (d) => (d.tracked ? {
      state: d.wifi_state,
      at: d.wifi_at,
      control: d.platform !== 'android' ? 'unsupported' : d.wifi_ready ? 'yes' : 'update',
      request: d.wifi_cmd_status ? { on: d.wifi_cmd_on, status: d.wifi_cmd_status, at: d.wifi_cmd_at } : null,
    } : null),
    ask: (id, on) => store.askWifi(id, { cmdId: crypto.randomUUID(), on, at: clock() }),
    async cancel(d) { if (open(d)) await store.setWifiStatus(d.id, d.wifi_cmd_id, null, clock()); },
    /** False if that's about an older request, or one that's already over. */
    async report(id, cmdId, status) {
      const d = await store.getDevice(id);
      if (d.wifi_cmd_id !== cmdId || !['waiting', 'accepted'].includes(d.wifi_cmd_status)) return false;
      await store.setWifiStatus(id, cmdId, status, clock());
      return true;
    },
  };
}
