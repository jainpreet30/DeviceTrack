// Gets an MDM push certificate from Apple, starting from nothing (deploy/README-MDM.md, step 2):
//   node scripts/mdm-cert-request.js start <your email> [country, e.g. IN]   -> vendor.csr, to upload at developer.apple.com
//   node scripts/mdm-cert-request.js sign  <certificate Apple gave you>      -> push-request.plist, to upload at identity.apple.com/pushcert
// Everything is saved in deploy/mdm/request, which git ignores. The .key files must never leave your computers.
// Same request format as MicroMDM's mdmctl.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { plist } from '../src/mdm.js';
import { identify, readCertificate, readKey } from './mdm-cert.js';

const APPLE = 'https://www.apple.com';
const ROOT = '/appleca/AppleIncRootCertificate.cer';
const defaultDir = fileURLToPath(new URL('../../deploy/mdm/request/', import.meta.url));

function openssl(args) {
  // On Windows it usually only comes with Git.
  for (const program of ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe']) {
    try { return execFileSync(program, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) {
      if (e.code !== 'ENOENT') throw new Error(`openssl failed: ${e.stderr}`);
    }
  }
  throw new Error('The openssl program was not found. Install Git for Windows, or run this on the Mac.');
}

/** A new private key and its request. An existing key is kept: losing one means starting over at Apple. */
function makeRequest(dir, name) {
  const at = (f) => path.join(dir, f);
  if (!fs.existsSync(at(`${name}.key`))) {
    openssl(['genrsa', '-out', at(`${name}.key`), '2048']);
    fs.chmodSync(at(`${name}.key`), 0o600);
  }
  openssl(['req', '-new', '-sha256', '-key', at(`${name}.key`), '-config', at('request.cnf'), '-out', at(`${name}.csr`)]);
}

export function start(email, country = 'IN', dir = defaultDir) {
  if (!/^[^\s@$\\#,]+@[^\s@$\\#,]+\.[^\s@$\\#,]+$/.test(email || '')) throw new Error('Give your work email address.');
  if (!/^[A-Za-z]{2}$/.test(country)) throw new Error('The country is two letters, for example IN.');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'request.cnf'),
    `[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nC=${country.toUpperCase()}\nCN=DeviceTrack MDM\nemailAddress=${email.toLowerCase()}\n`);
  makeRequest(dir, 'vendor');
  return path.join(dir, 'vendor.csr');
}

async function appleCertificate(file, get) {
  const res = await get(APPLE + file, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`Couldn't download ${APPLE + file} (${res.status}).`);
  return new crypto.X509Certificate(Buffer.from(await res.arrayBuffer()));
}

export async function sign(certFile, dir = defaultDir, get = fetch) {
  const at = (f) => path.join(dir, f);
  if (!fs.existsSync(at('vendor.key'))) throw new Error('Run "start" first, on this computer: its private key is needed.');
  const vendor = readCertificate(certFile);
  const info = identify(vendor);
  if (info.kind === 'push') throw new Error('This already is the MDM push certificate. Nothing left to sign.');
  if (info.kind !== 'vendor') throw new Error(`${info.text}\nAn MDM vendor (MDM CSR) certificate is needed here.`);
  if (info.expired) throw new Error('This vendor certificate has expired.');
  const key = readKey(at('vendor.key'), vendor);

  // Apple wants the whole chain: this certificate, the one that signed it, and Apple's root.
  const generation = /OU=(G\d+)/.exec(vendor.issuer)?.[1] ?? 'G3';
  const [between, root] = await Promise.all([appleCertificate(`/certificateauthority/AppleWWDRCA${generation}.cer`, get), appleCertificate(ROOT, get)]);
  if (!vendor.verify(between.publicKey) || !between.verify(root.publicKey)) throw new Error("Apple's certificates don't match this one. Download it from Apple again.");

  makeRequest(dir, 'push');
  const csr = Buffer.from(fs.readFileSync(at('push.csr'), 'utf8').replace(/-----[^-]+-----|\s/g, ''), 'base64');
  const request = plist({
    PushCertRequestCSR: csr.toString('base64'),
    PushCertCertificateChain: [vendor, between, root].map((c) => c.toString().trimEnd() + '\n').join(''),
    PushCertSignature: crypto.sign('sha256', csr, key).toString('base64'),
  });
  fs.writeFileSync(at('push-request.plist'), Buffer.from(request).toString('base64'));
  return at('push-request.plist');
}

async function main([command, a, b]) {
  if (command === 'start') {
    console.log(`Saved ${start(a, b)}\nNext: developer.apple.com/account > Certificates > + > MDM CSR, and upload that file.\nIf MDM CSR isn't in the list, the Account Holder has to ask Apple for it first.\nKeep vendor.key private.`);
  } else if (command === 'sign' && a) {
    console.log(`Saved ${await sign(a)}\nNext: upload that file at identity.apple.com/pushcert, with a company Apple Account you'll still have next year.\nThe certificate you get belongs with push.key in the same folder. Keep push.key private.`);
  } else throw new Error('Usage: node scripts/mdm-cert-request.js start <your email> [country]\n       node scripts/mdm-cert-request.js sign <certificate Apple gave you>');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exitCode = 1; });
}
