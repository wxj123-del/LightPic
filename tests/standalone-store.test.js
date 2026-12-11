const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../server/standalone/sqlite');
const { createCloudStore, TASKS, QUOTAS } = require('../cloudfunctions/imgSecCheck/service');

test('standalone SQLite preserves tasks and quotas across restart and rolls back failed writes', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lightpic-db-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  let database = createDatabase(path.join(directory, 'safety.sqlite'));
  let store = createCloudStore(database);
  await store.mutate(TASKS, 'task-one', () => ({ _id: 'task-one', owner: 'owner', status: 'pending', traceId: 'trace-one', expiresAt: 100, cleaned: false }));
  await assert.rejects(database.runTransaction(async (transaction) => {
    await transaction.set(transaction.collection(TASKS).doc('task-one'), { status: 'pass' });
    throw new Error('rollback');
  }), /rollback/);
  assert.equal((await store.get(TASKS, 'task-one')).status, 'pending');
  await database.close();
  database = createDatabase(path.join(directory, 'safety.sqlite')); store = createCloudStore(database);
  assert.equal((await store.findTaskByTrace('trace-one')).owner, 'owner');
  assert.equal((await store.cleanupTasks(200)).length, 1);
  await store.remove(TASKS, 'task-one');
  assert.equal(await store.get(TASKS, 'task-one'), null);
  await database.close();
});

test('standalone quota reservations are atomic and configurable without the cloud lifetime cutoff', async () => {
  const database = createDatabase(':memory:');
  const store = createCloudStore(database, { dailyImageLimit: 63, dailyTextLimit: 500, globalCallLimit: null });
  await store.mutate(QUOTAS, 'global', () => ({ _id: 'global', calls: 200000, nextAt: 0, leaseId: '', leaseExpiresAt: 0 }));
  const timestamp = Date.now();
  const results = await Promise.all(Array.from({ length: 70 }, () => store.reserveQuota({ owner: 'owner', action: 'prepare', timestamp })));
  assert.equal(results.filter((result) => result.allowed).length, 63);
  assert.equal(results.filter((result) => result.code === 'USER_IMAGE_QUOTA').length, 7);
  await database.close();
});

test('standalone readers never observe uncommitted approvals', async () => {
  const database = createDatabase(':memory:');
  const store = createCloudStore(database);
  await store.mutate(TASKS, 'task', () => ({ _id: 'task', status: 'pending' }));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const transaction = database.runTransaction(async (tx) => {
    await tx.set(tx.collection(TASKS).doc('task'), { status: 'pass' });
    await gate;
    throw new Error('rollback');
  });
  let observed = false;
  const read = store.get(TASKS, 'task').then((value) => { observed = true; return value; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(observed, false);
  release();
  await assert.rejects(transaction, /rollback/);
  assert.equal((await read).status, 'pending');
  await database.close();
});
