const test = require('node:test');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const http = require('node:http');
const { once } = require('node:events');
const serverRequire = createRequire(require.resolve('../cloudfunctions/imgSecCheck/package.json'));
const databaseRequire = createRequire(serverRequire.resolve('@cloudbase/database/package.json'));
const sdkRequire = createRequire(serverRequire.resolve('@cloudbase/node-sdk/package.json'));

test('CloudBase resolves maintained dependencies with callable and default import contracts', () => {
  assert.equal(sdkRequire('axios/package.json').version, '0.33.0');
  for (const name of ['lodash.set', 'lodash.unset']) {
    const method = databaseRequire(name);
    assert.equal(typeof method, 'function');
    assert.equal(method.default, method);
    const methodRequire = createRequire(databaseRequire.resolve(name));
    assert.equal(methodRequire('lodash/package.json').version, '4.18.1');
  }
  assert.equal(typeof serverRequire('wx-server-sdk').init, 'function');
});

test('database path updates retain array semantics and block prototype mutation', () => {
  const set = databaseRequire('lodash.set');
  const unset = databaseRequire('lodash.unset');
  const doc = {};
  assert.equal(set(doc, 'items[0].status', 'pass'), doc);
  assert.deepEqual(doc, { items: [{ status: 'pass' }] });
  assert.equal(unset(doc, ['items', '0', 'status']), true);
  assert.deepEqual(doc, { items: [{}] });
  for (const path of ['__proto__.lightpicDependencyCheck', ['__proto__', 'lightpicDependencyCheck'], 'constructor.prototype.lightpicDependencyCheck']) {
    set({}, path, 'polluted');
    assert.equal({}.lightpicDependencyCheck, undefined);
  }
  assert.equal(unset({}, ['__proto__', 'toString']), false);
  assert.equal(typeof {}.toString, 'function');
});

test('CloudBase Axios client sends and decodes real HTTP requests and honors timeout', async (t) => {
  const server = http.createServer((req, res) => {
    if (req.url === '/slow') return;
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ method: req.method, body: body ? JSON.parse(body) : null }));
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { CloudBase } = sdkRequire('./dist/cloudbase');
  const client = Object.create(CloudBase.prototype).requestClient;
  const url = `http://127.0.0.1:${server.address().port}`;
  const response = await client.post({ url, method: 'post', data: { status: 'pending' }, proxy: false });
  assert.deepEqual(response.data, { method: 'POST', body: { status: 'pending' } });
  await assert.rejects(client.get({ url: url + '/slow', timeout: 25, proxy: false }), (error) => error.code === 'ECONNABORTED');
});

test('real WeChat SDK serializes content safety transactions and cleanup queries', async (t) => {
  t.mock.method(sdkRequire('./dist/utils/cloudplatform'), 'preflightRuntimeCloudPlatform', async () => {});
  const cloud = serverRequire('wx-server-sdk');
  cloud.init({ env: 'local-compatibility-test' });
  const db = cloud.database();
  const { Db } = databaseRequire('./dist/commonjs');
  const requests = [];
  class Transport {
    async send(action, params) {
      requests.push({ action, params });
      if (action === 'database.startTransaction') return { transactionId: 'test-transaction' };
      if (action === 'database.getDocument') return { data: { list: [JSON.stringify({ _id: 'task', status: 'pending', expiresAt: 100 })] } };
      if (action === 'database.modifyDocument') return { data: { updated: 1 } };
      if (action === 'database.removeDocument') return { data: { deleted: 1 } };
      if (action === 'database.commitTransaction') return {};
      throw new Error(`Unexpected SDK operation: ${action}`);
    }
  }
  const original = Db.reqClass;
  Db.reqClass = Transport;
  t.after(() => { Db.reqClass = original; });
  const { createCloudStore, TASKS } = require('../cloudfunctions/imgSecCheck/service');
  const store = createCloudStore(db);
  const next = await store.mutate(TASKS, 'task', (task) => ({ ...task, status: 'pass' }));
  assert.equal(next.status, 'pass');
  const write = requests.find((request) => request.action === 'database.modifyDocument');
  assert.equal(write.params.transactionId, 'test-transaction');
  assert.equal(JSON.parse(write.params.data).status, 'pass');
  assert.equal(JSON.parse(write.params.data)._id, undefined);
  assert.equal(requests.at(-1).action, 'database.commitTransaction');
  assert.equal((await store.cleanupTasks(200)).length, 1);
  await store.remove(TASKS, 'task');
  assert.equal(requests.at(-1).action, 'database.removeDocument');
});
