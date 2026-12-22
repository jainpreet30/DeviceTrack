// Minimal Apple Push Notification client (token-based auth with a .p8 key), no dependencies.
import http2 from 'node:http2';
import crypto from 'node:crypto';

const b64url = (x) => Buffer.from(x).toString('base64url');

export function createApns({ keyP8, keyId, teamId, bundleId }) {
  if (!keyP8 || !keyId || !teamId || !bundleId) return null;
  const key = crypto.createPrivateKey(keyP8);
  let jwt = '';
  let jwtAt = 0;

  function authToken() {
    // Apple accepts a token for up to an hour and rejects refreshing it more than every 20 minutes.
    if (jwt && Date.now() - jwtAt < 40 * 60 * 1000) return jwt;
    const header = b64url(JSON.stringify({ alg: 'ES256', kid: keyId }));
    const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(Date.now() / 1000) }));
    const sig = crypto.sign('sha256', Buffer.from(`${header}.${claims}`), { key, dsaEncoding: 'ieee-p1363' });
    jwt = `${header}.${claims}.${b64url(sig)}`;
    jwtAt = Date.now();
    return jwt;
  }

  /** Sends an alert to one device. `env` is 'sandbox' (Xcode debug builds) or 'production' (TestFlight / ad hoc). */
  function send(deviceToken, env, { title, body }) {
    const host = env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const payload = JSON.stringify({ aps: { alert: { title, body }, sound: 'default', category: 'CHECK_IN' } });
    return new Promise((resolve, reject) => {
      const client = http2.connect(host);
      client.on('error', reject);
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${authToken()}`,
        'apns-topic': bundleId,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'content-type': 'application/json',
      });
      let status = 0;
      let text = '';
      req.setEncoding('utf8');
      req.on('response', (h) => { status = h[':status']; });
      req.on('data', (c) => { text += c; });
      req.on('end', () => {
        client.close();
        status === 200 ? resolve(true) : reject(new Error(`APNs ${status}: ${text}`));
      });
      req.on('error', (e) => { client.close(); reject(e); });
      req.end(payload);
    });
  }

  return { send };
}
