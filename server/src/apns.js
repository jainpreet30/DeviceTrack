// Minimal Apple Push Notification client (token-based auth with a .p8 key), no dependencies.
import http2 from 'node:http2';
import crypto from 'node:crypto';

const b64url = (x) => Buffer.from(x).toString('base64url');

/** What Apple gets for a message, without the address and key. */
export function pushRequest({ title, body, category = 'CHECK_IN', sound = 'default', urgent, wake, collapseId, expires, data }) {
  const aps = title ? { alert: { title, body }, sound, category } : {};
  if (title && urgent) aps['interruption-level'] = 'time-sensitive';
  if (wake || !title) aps['content-available'] = 1;
  return {
    payload: { ...data, aps },
    headers: {
      'apns-push-type': title ? 'alert' : 'background',
      'apns-priority': title ? '10' : '5', // Apple refuses 10 for a push that shows nothing
      ...(collapseId ? { 'apns-collapse-id': collapseId } : {}),
      ...(expires !== undefined ? { 'apns-expiration': String(expires) } : {}),
    },
  };
}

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

  /**
   * Sends to one device. `env` is 'sandbox' (Xcode debug builds) or 'production' (TestFlight / ad hoc).
   * Without a title nothing is shown: it only wakes the app. `wake` also does that for an alert.
   * `urgent` gets through Focus. `expires` (seconds since 1970): how long Apple keeps it for a phone that's offline.
   */
  function send(deviceToken, env, message) {
    const host = env === 'sandbox' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    const { headers, payload } = pushRequest(message);
    return new Promise((resolve, reject) => {
      const client = http2.connect(host);
      client.on('error', reject);
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${deviceToken}`,
        authorization: `bearer ${authToken()}`,
        'apns-topic': bundleId,
        ...headers,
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
      req.end(JSON.stringify(payload));
    });
  }

  return { send };
}
