// Makes the certificate that proves to the MDM which device it's talking to. Uses the openssl program.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);

export async function createIdentity({ caCert, caKey, name }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dt-mdm-')); // private to this user
  const at = (f) => path.join(dir, f);
  const password = crypto.randomBytes(16).toString('hex');
  const openssl = (args) => run('openssl', args, { env: { ...process.env, P12_PASS: password } });
  try {
    await fs.writeFile(at('req.cnf'), `[req]\nprompt=no\ndistinguished_name=dn\n[dn]\nCN=${name.replace(/[^\w .-]/g, '')}\n`);
    await fs.writeFile(at('ext.cnf'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=clientAuth\n');
    await openssl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-config', at('req.cnf'), '-keyout', at('key.pem'), '-out', at('req.pem')]);
    await openssl(['x509', '-req', '-sha256', '-in', at('req.pem'), '-CA', caCert, '-CAkey', caKey,
      '-set_serial', `0x${crypto.randomBytes(15).toString('hex')}`, '-days', '3650', '-extfile', at('ext.cnf'), '-out', at('cert.pem')]);
    // iOS doesn't read every newer format, so ask for the one it always could. The random password is only for this file.
    await openssl(['pkcs12', '-export', '-inkey', at('key.pem'), '-in', at('cert.pem'), '-name', 'DeviceTrack',
      '-keypbe', 'PBE-SHA1-3DES', '-certpbe', 'PBE-SHA1-3DES', '-macalg', 'sha1', '-passout', 'env:P12_PASS', '-out', at('id.p12')]);
    return { p12: await fs.readFile(at('id.p12')), password };
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
