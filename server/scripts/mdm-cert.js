// Says which Apple certificate a file is, and gives the right one to the MDM.
//   node scripts/mdm-cert.js check  <certificate> [private key]
//   node scripts/mdm-cert.js upload <certificate> <private key>     (needs MDM_URL and MDM_API_KEY)
// Prints nothing secret. The last line of a successful upload is TOPIC=...
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const field = (subject, key) => subject.split('\n').find((l) => l.startsWith(`${key}=`))?.slice(key.length + 1) ?? '';

/** kind 'push' is the only one the MDM can use. */
export function identify(cert, now = new Date()) {
  const cn = field(cert.subject, 'CN');
  const topic = field(cert.subject, 'UID');
  const about = { cn, expires: new Date(cert.validTo), expired: new Date(cert.validTo) < now };
  if (/^com\.apple\.mgmt\./.test(topic)) return { kind: 'push', topic, ...about, text: 'MDM push certificate. This is the one the MDM needs.' };
  if (/mdm vendor|mdm csr/i.test(cn)) {
    return { kind: 'vendor', ...about, text: 'MDM vendor (CSR signing) certificate. Good, but not the final one: it signs a request, which identity.apple.com/pushcert turns into the MDM push certificate.' };
  }
  if (/push services|push ios|voip/i.test(cn)) return { kind: 'app-push', ...about, text: "App push certificate. It sends an app's notifications and can't control devices." };
  if (/^(apple|iphone|ios) (development|distribution|developer)|^mac /i.test(cn)) {
    return { kind: 'signing', ...about, text: "App signing certificate. It builds and signs the app, and can't control devices." };
  }
  if (cert.subjectAltName) return { kind: 'https', ...about, text: "Website (HTTPS) certificate. It can't control devices." };
  return { kind: 'unknown', ...about, text: "Not an MDM push certificate: those have com.apple.mgmt.… in their subject." };
}

export function readCertificate(file) {
  try { return new crypto.X509Certificate(fs.readFileSync(file)); } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`File not found: ${file}`);
    throw new Error(/\.(p12|pfx)$/i.test(file)
      ? 'This is a .p12 file (certificate and key together). Split it first:\n  openssl pkcs12 -in FILE.p12 -clcerts -nokeys -out push.pem\n  openssl pkcs12 -in FILE.p12 -nocerts -nodes -out push.key'
      : `Not a certificate file (.pem or .cer): ${file}`);
  }
}

export function readKey(file, cert) {
  let key;
  try { key = crypto.createPrivateKey(fs.readFileSync(file)); } catch (e) {
    if (e.code === 'ENOENT') throw new Error(`File not found: ${file}`);
    throw new Error(/passphrase|interrupted|password/i.test(e.message)
      ? 'The private key has a password. Remove it first:  openssl rsa -in push.key -out push-open.key'
      : `Not a private key file: ${file}`);
  }
  if (!cert.checkPrivateKey(key)) throw new Error("The private key doesn't belong to this certificate. Use the key that was made together with its request.");
  return key;
}

async function main([command, certFile, keyFile]) {
  if (!['check', 'upload'].includes(command) || !certFile || (command === 'upload' && !keyFile)) {
    throw new Error('Usage: node scripts/mdm-cert.js check <certificate> [private key]\n       node scripts/mdm-cert.js upload <certificate> <private key>');
  }
  const cert = readCertificate(certFile);
  const info = identify(cert);
  console.log(`${info.text}\n  Name:    ${info.cn || '(none)'}\n  Expires: ${info.expires.toISOString().slice(0, 10)}${info.expired ? '  (EXPIRED)' : ''}`);
  const key = keyFile ? readKey(keyFile, cert) : null;
  if (key) console.log('  Private key: matches');
  if (command === 'check') { if (info.kind !== 'push' || info.expired) process.exitCode = 2; return; }

  if (info.kind !== 'push') throw new Error('Not uploaded.');
  if (info.expired) throw new Error('Not uploaded: renew it at identity.apple.com/pushcert (renew, not create).');
  const { MDM_URL: url, MDM_API_KEY: apiKey } = process.env;
  if (!url || !apiKey) throw new Error('MDM_URL and MDM_API_KEY are not set.');
  const res = await fetch(`${url.replace(/\/+$/, '')}/v1/pushcert`, {
    method: 'PUT', headers: { Authorization: `Basic ${Buffer.from(`nanomdm:${apiKey}`).toString('base64')}` },
    body: cert.toString() + key.export({ type: 'pkcs8', format: 'pem' }), signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`The MDM server said ${res.status}: ${text.slice(0, 200)}`);
  console.log(`Uploaded.\nTOPIC=${JSON.parse(text).topic || info.topic}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
