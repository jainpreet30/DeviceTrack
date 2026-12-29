// The certificate request for Apple, with a stand-in for Apple's own certificates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { start, sign } from '../scripts/mdm-cert-request.js';

test('certificate request: keys are kept, and Apple gets a request it can check', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-req-'));
  const at = (f) => path.join(dir, f);
  const ssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe', env: { ...process.env, MSYS_NO_PATHCONV: '1' } });
  try {
    assert.throws(() => start('nope', 'IN', dir), /email/);
    assert.throws(() => start('a@acme.com', 'India', dir), /two letters/);
    await assert.rejects(sign(at('x.cer'), dir), /Run "start" first/);
    start('It@Acme.com', 'in', dir);
    const vendorKey = fs.readFileSync(at('vendor.key'), 'utf8');
    start('it@acme.com', 'IN', dir);
    assert.equal(fs.readFileSync(at('vendor.key'), 'utf8'), vendorKey);

    fs.writeFileSync(at('ca.ext'), 'basicConstraints=critical,CA:TRUE\n');
    ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=Root', '-keyout', 'root.key', '-out', 'root.pem', '-days', '9');
    ssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/OU=G3/CN=WWDR', '-keyout', 'mid.key', '-out', 'mid.csr');
    ssl('x509', '-req', '-in', 'mid.csr', '-CA', 'root.pem', '-CAkey', 'root.key', '-set_serial', '2', '-extfile', 'ca.ext', '-days', '9', '-out', 'mid.pem');
    ssl('x509', '-req', '-in', 'vendor.csr', '-CA', 'mid.pem', '-CAkey', 'mid.key', '-set_serial', '3', '-days', '9', '-out', 'app.pem');
    await assert.rejects(sign(at('app.pem'), dir), /vendor/); // right key, wrong kind of certificate
    ssl('req', '-new', '-key', 'vendor.key', '-subj', '/CN=MDM Vendor: Acme', '-out', 'named.csr');
    ssl('x509', '-req', '-in', 'named.csr', '-CA', 'mid.pem', '-CAkey', 'mid.key', '-set_serial', '4', '-days', '9', '-out', 'vendor.pem');

    const asked = [];
    const apple = (swap) => async (url) => { asked.push(url); return new Response(fs.readFileSync(at(url.includes('Root') === !swap ? 'root.pem' : 'mid.pem'))); };
    await assert.rejects(sign(at('vendor.pem'), dir, apple(true)), /don't match/);
    const out = await sign(at('vendor.pem'), dir, apple(false));
    assert.ok(asked.includes('https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer'));

    const xml = Buffer.from(fs.readFileSync(out, 'utf8'), 'base64').toString();
    const value = (k) => new RegExp(`<key>${k}</key>\\s*<string>([^<]*)</string>`).exec(xml)[1];
    const csr = Buffer.from(value('PushCertRequestCSR'), 'base64');
    const chain = value('PushCertCertificateChain').match(/-----BEGIN[\s\S]+?-----END CERTIFICATE-----/g).map((c) => new crypto.X509Certificate(c));
    assert.equal(chain.length, 3);
    assert.ok(crypto.verify('sha256', csr, chain[0].publicKey, Buffer.from(value('PushCertSignature'), 'base64')));
    assert.match(ssl('req', '-in', 'push.csr', '-noout', '-verify', '-subject').toString(), /it@acme\.com/);
    assert.notEqual(fs.readFileSync(at('push.key'), 'utf8'), vendorKey);
    assert.ok(!xml.includes('PRIVATE'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
