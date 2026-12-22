import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDevelopers } from '../src/config.js';

test('DEVELOPERS list: ids from names, trimmed, no duplicates', () => {
  assert.deepEqual(parseDevelopers(' Rahul S , Priya,,rahul s, Amit! '), [
    { id: 'dev-rahul-s', name: 'Rahul S' },
    { id: 'dev-priya', name: 'Priya' },
    { id: 'dev-amit', name: 'Amit!' },
  ]);
  assert.deepEqual(parseDevelopers(''), []);
});

test('on-disk database creates its folder on first start', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createDb } = await import('../src/db.js');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-'));
  const db = await createDb(`pglite:${path.join(root, 'nested', 'pglite')}`);
  assert.deepEqual(await db.query('select 1 as one'), [{ one: 1 }]);
  await db.close();
  fs.rmSync(root, { recursive: true, force: true });
});
