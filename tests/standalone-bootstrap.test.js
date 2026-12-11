const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { bootstrap } = require('../server/standalone/bootstrap');

test('standalone bootstrap preserves private credentials across deployments and creates no automatic activation', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lightpic-bootstrap-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'private', 'standalone.env'), secretFile = path.join(directory, 'input');
  await fs.writeFile(secretFile, 'test-only-credential-not-real', { mode: 0o600 });
  assert.equal(bootstrap({ filename, secretFile }).appSecretConfigured, true);
  const first = await fs.readFile(filename, 'utf8');
  bootstrap({ filename });
  assert.equal(await fs.readFile(filename, 'utf8'), first);
  assert.equal((await fs.stat(filename)).mode & 0o777, 0o600);
  assert.match(first, /LIGHTPIC_SAFETY_READY=false/);
  assert.match(first, /LIGHTPIC_PUBLIC_ORIGIN=\n/);
  await fs.writeFile(secretFile, 'invalid\ncredential');
  assert.throws(() => bootstrap({ filename, secretFile }), /INVALID_APP_SECRET/);
  assert.equal(await fs.readFile(filename, 'utf8'), first);
});
