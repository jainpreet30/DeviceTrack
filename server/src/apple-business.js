// iPhones and iPads managed by Apple Business instead of our own MDM server (IOS_LOCK=apple-business).
// Apple Business gives the app permission, through one profile uploaded there once. The app then locks the
// device to itself on return and unlocks it at check-in. This server only says when, so it needs no
// certificate and no public address. It can't lock from afar: a device returned any other way locks as soon
// as DeviceTrack is opened on it. Same shape as createMdm in mdm.js.
import { UserError } from './service.js';
import { plist, setupProfile } from './mdm.js';

export function createAppleBusiness({ store, bundleId }) {
  const lockWhenFree = (d) => Boolean(d.mdm_apple && !d.maintenance && !d.mdm_open);
  const change = async (id, fields) => {
    if ((await store.getDevice(id))?.mdm_apple) await store.setMdm(id, fields);
  };
  return {
    enabled: true,
    mode: 'apple-business',
    checkedOut: (id) => change(id, { mdm_open: false, mdm_self_locked: false }),
    returned: (id) => change(id, { mdm_open: false }),
    maintenance: (id, on) => (on ? change(id, { mdm_self_locked: false }) : Promise.resolve()),
    removing: async () => {}, // the app notices it was removed, and lets go by itself
    async phoneLock(id, locked) {
      const d = await store.getDevice(id);
      if (!d || d.holder_id || !lockWhenFree(d)) return; // checked in or unlocked since
      await store.setMdm(id, { mdm_self_locked: locked, mdm_error: locked ? null
        : "The app wasn't allowed to lock this device. Check that it's supervised and that the permission profile is on it." });
    },
    unlock: (id) => change(id, { mdm_open: true, mdm_self_locked: false }),
    lock: (id) => change(id, { mdm_open: false }),
    /** Per device, once it's in Apple Business and has the profile. */
    turnOn: (id, on) => store.setMdm(id, { mdm_apple: on, mdm_open: false, mdm_self_locked: false, mdm_error: null }),
    lockWhenFree,
    view(d) {
      if (d.platform !== 'ios' || !d.tracked) return null;
      return { managed: d.mdm_apple, ready: true, supervised: null, locked: Boolean(d.mdm_apple && d.mdm_self_locked),
        waiting: false, open: d.mdm_open, error: d.mdm_error };
    },
    reconcile: async () => {},
    status: () => ({ enabled: true, mode: 'apple-business' }),
    /** The same file for every device, with nothing secret in it. */
    permissionProfile() {
      if (!/^[A-Za-z0-9.-]+$/.test(bundleId) || !bundleId.includes('.')) throw new UserError("Set IOS_BUNDLE_ID on the server to the app's bundle ID first.");
      return plist(setupProfile(bundleId));
    },
  };
}
