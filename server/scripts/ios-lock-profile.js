// Writes the permission profile to upload in Apple Business (deploy/README-APPLE-BUSINESS.md):
//   node scripts/ios-lock-profile.js com.yourcompany.devicetrack
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createAppleBusiness } from '../src/apple-business.js';

const bundleId = process.argv[2] || '';
if (!bundleId || bundleId.startsWith('com.example.')) {
  console.error("Give the app's real bundle ID, for example: node scripts/ios-lock-profile.js com.yourcompany.devicetrack");
  process.exit(1);
}
try {
  const file = resolve('devicetrack-lock-permission.mobileconfig');
  writeFileSync(file, createAppleBusiness({ store: null, bundleId }).permissionProfile());
  console.log(`Saved ${file}`);
} catch (e) {
  console.error(e.message.startsWith('Set IOS_BUNDLE_ID') ? `"${bundleId}" is not a bundle ID.` : e.message);
  process.exit(1);
}
