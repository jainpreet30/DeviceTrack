// Longest allowed text per field. The dashboard (public/index.html) and both apps use the same numbers.
import { UserError } from './service.js';

export const MAX = {
  developerName: 40, deviceName: 60, model: 60, osVersion: 20, assetTag: 30, notes: 300, wifiPoint: 60, project: 30, username: 40, password: 200,
  id: 200, // ids are looked up, never typed: cutting one short would make it match nobody
};

/** Trims and tidies spaces. Too long is an error, not a silent cut. `keep` is the current value, always allowed. */
export function limited(value, label, max, keep = null) {
  if (typeof value !== 'string') return undefined;
  const text = value.trim().replace(/[^\S\n]+/g, ' ');
  if (text !== keep && [...text].length > max) throw new UserError(`${label} can be up to ${max} characters.`);
  return text;
}

/** A developer's name: letters in any language, numbers, spaces and . ' ( ) - but no emoji or symbols. */
export function personName(value, label = 'Name', keep = null) {
  const text = limited(value, label, MAX.developerName, keep);
  if (text && text !== keep && !(/^[\p{L}\p{M}\p{N} .'’()-]+$/u.test(text) && /\p{L}/u.test(text))) {
    throw new UserError(`${label} can only have letters, numbers, spaces and . ' ( ) -`);
  }
  return text;
}
