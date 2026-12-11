const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const { createRuntime, SESSION_SECONDS } = require('../server/standalone/runtime');
const { readConfig } = require('../server/standalone/config');
const { createServer, PREFIX, CALLBACK } = require('../server/standalone/server');
const { signature } = require('../cloudfunctions/imgSecCheck/wechat-callback');
const { CALLBACKS } = require('../cloudfunctions/imgSecCheck/service');
const vm = require('node:vm');
const { createTransport } = require('../miniprogram/utils/safety-api');

const jpeg = Buffer.from([255, 216, 255, 224, 1, 2, 255, 217]);
function encrypted(payload, config) {
  const bytes = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  const plain = Buffer.concat([crypto.randomBytes(16), length, bytes, Buffer.from(config.appid)]);
  const padding = 32 - plain.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); cipher.setAutoPadding(false);
  const Encrypt = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = 'callback-nonce';
  return { query: new URLSearchParams({ timestamp, nonce, encrypt_type: 'aes', msg_signature: signature(config.token, timestamp, nonce, Encrypt) }), body: { Encrypt } };
}

async function fixture(t, overrides = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lightpic-http-'));
  const config = { ...readConfig({ LIGHTPIC_APPID: 'wx1234567890abcdef', LIGHTPIC_APP_SECRET: 's'.repeat(32),
    LIGHTPIC_CALLBACK_TOKEN: 'testToken', LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43),
    LIGHTPIC_MEDIA_SIGNING_KEY: 'a'.repeat(64), LIGHTPIC_PUBLIC_ORIGIN: 'https://images.example.test',
    LIGHTPIC_DATA_DIR: directory, LIGHTPIC_SAFETY_READY: 'true', LIGHTPIC_TRUST_PROXY: 'true' }), ...overrides };
  const calls = [], logs = [];
  let time = Date.now();
  const provider = { codeToSession: async (code) => ({ openid: code === 'other-code' ? 'owner-two' : 'owner-one' }),
    async mediaCheckAsync(input) { calls.push(input); return { errCode: 0, traceId: 'trace-' + calls.length }; },
    async msgSecCheck() { return { errCode: 0, result: { suggest: 'pass' } }; } };
  let runtime, server, base;
  async function start() {
    runtime = createRuntime({ config, wechat: provider, now: () => time });
    server = createServer({ runtime, now: () => time, log: (entry) => logs.push(entry) });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    base = `http://127.0.0.1:${server.address().port}`;
  }
  async function stop() {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); });
    await runtime.close();
  }
  await start();
  t.after(async () => { await stop(); await fs.rm(directory, { recursive: true, force: true }); });
  const request = (route, { method = 'GET', data, token, headers = {} } = {}) => {
    const multipart = data instanceof FormData;
    return fetch(base + route, { method, headers: { 'x-forwarded-proto': 'https',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data !== undefined && !multipart ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(data === undefined ? {} : { body: multipart ? data : JSON.stringify(data) }) });
  };
  const login = async (code = 'user-code') => (await (await request(PREFIX + '/sessions', { method: 'POST', data: { code } })).json()).token;
  const prepare = async (token) => (await (await request(PREFIX + '/tasks', { method: 'POST', data: {}, token })).json());
  const upload = async (token, id) => {
    const data = new FormData(); data.append('file', new Blob([jpeg], { type: 'image/jpeg' }), '../../untrusted-name.jpg');
    return request(`${PREFIX}/tasks/${id}/file`, { method: 'POST', data, token });
  };
  const callback = async (trace, suggest = 'pass') => {
    const input = encrypted({ MsgType: 'event', Event: 'wxa_media_check', appid: config.appid, version: 2,
      trace_id: trace, errcode: 0, result: { suggest } }, config);
    return request(CALLBACK + '?' + input.query, { method: 'POST', data: input.body });
  };
  return { config, directory, calls, logs, provider, request, login, prepare, upload, callback,
    get runtime() { return runtime; }, advance(ms) { time += ms; }, async restart() { await stop(); await start(); } };
}

test('standalone HTTP requires TLS, actual login and task ownership; forged identity headers never authorize', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/healthz')).status, 200);
  assert.equal((await f.request(PREFIX + '/tasks', { method: 'POST', data: {}, headers: { 'x-forwarded-proto': 'http' } })).status, 426);
  assert.equal((await f.request(PREFIX + '/tasks', { method: 'POST', data: {}, headers: { 'x-wx-openid': 'owner-one', 'x-wx-source': 'other' } })).status, 401);
  assert.equal((await f.request(PREFIX + '/sessions', { method: 'POST', data: { code: 'code', OPENID: 'forged' } })).status, 400);
  assert.equal((await f.request(PREFIX + '/sessions', { method: 'POST', data: {} })).status, 400);
  const token = await f.login(), other = await f.login('other-code');
  const task = await f.prepare(token);
  assert.equal(task.status, 'ready');
  assert.equal((await f.request(`${PREFIX}/tasks/${task.taskId}`, { token: other })).status, 404);
  assert.equal((await f.upload(other, task.taskId)).status, 404);
  assert.equal((await f.request(`${PREFIX}/tasks/${task.taskId}/submissions`, { method: 'POST', token,
    data: { fileID: 'local://' + '0'.repeat(32) } })).status, 400);
  assert.ok(!JSON.stringify(f.logs).includes(token));
});

test('standalone samples only pass after authenticated durable callbacks and survive process restart', async (t) => {
  const f = await fixture(t);
  const token = await f.login(), task = await f.prepare(token);
  const upload = await f.upload(token, task.taskId);
  assert.equal(upload.status, 200);
  const { fileID } = await upload.json();
  const submitted = await f.request(`${PREFIX}/tasks/${task.taskId}/submissions`, { method: 'POST', token, data: { fileID } });
  assert.equal((await submitted.json()).status, 'pending');
  const media = new URL(f.calls[0].mediaUrl);
  assert.equal((await f.request(media.pathname + media.search)).status, 200);
  media.searchParams.set('signature', '0'.repeat(64));
  assert.equal((await f.request(media.pathname + media.search)).status, 403);
  assert.equal((await f.request(CALLBACK, { method: 'POST', data: { Event: 'wxa_media_check', result: { suggest: 'pass' } },
    headers: { 'x-wx-source': 'other' } })).status, 403);
  assert.equal((await (await f.request(`${PREFIX}/tasks/${task.taskId}`, { token })).json()).status, 'pending');
  await f.restart();
  assert.equal((await f.callback('trace-1')).status, 200);
  assert.equal((await (await f.request(`${PREFIX}/tasks/${task.taskId}`, { token })).json()).status, 'pass');
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
});

test('standalone callback persistence failures retry and review/risky outcomes remain blocked', async (t) => {
  for (const suggest of ['review', 'risky']) {
    const f = await fixture(t), token = await f.login(), task = await f.prepare(token);
    const { fileID } = await (await f.upload(token, task.taskId)).json();
    await f.request(`${PREFIX}/tasks/${task.taskId}/submissions`, { method: 'POST', token, data: { fileID } });
    const mutate = f.runtime.store.mutate;
    f.runtime.store.mutate = async (name, ...args) => { if (name === CALLBACKS) throw new Error('database down'); return mutate(name, ...args); };
    assert.equal((await f.callback('trace-1', suggest)).status, 503);
    f.runtime.store.mutate = mutate;
    assert.equal((await f.callback('trace-1', suggest)).status, 200);
    const result = await (await f.request(`${PREFIX}/tasks/${task.taskId}`, { token })).json();
    assert.equal(result.status, suggest === 'review' ? 'review' : 'reject');
  }
});

test('standalone sessions expire and owner cleanup removes unsubmitted uploads', async (t) => {
  const f = await fixture(t), token = await f.login(), task = await f.prepare(token);
  await f.upload(token, task.taskId);
  f.advance(SESSION_SECONDS * 1000 + 1);
  assert.equal((await f.request(`${PREFIX}/tasks/${task.taskId}`, { token })).status, 401);
  await f.runtime.cleanup();
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
});

test('standalone ignores proxy headers unless the operator explicitly trusts a private proxy', async (t) => {
  const f = await fixture(t, { trustProxy: false });
  assert.equal((await f.request(PREFIX + '/sessions', { method: 'POST', data: { code: 'code' } })).status, 426);
  const unavailable = await fixture(t, { ready: false, missing: ['APP_SECRET'] });
  assert.equal((await unavailable.request('/readyz')).status, 503);
  assert.equal((await unavailable.request(PREFIX + '/sessions', { method: 'POST', data: { code: 'code' } })).status, 503);
});

test('mini-program self-hosted mode reaches SQLite and an encrypted callback without any cloud SDK calls', async (t) => {
  const f = await fixture(t);
  f.provider.mediaCheckAsync = async () => {
    assert.equal((await f.callback('early-trace')).status, 200);
    return { errCode: 0, traceId: 'early-trace' };
  };
  const removed = [];
  const platform = {
    cloud: new Proxy({}, { get() { throw new Error('Cloud SDK is forbidden'); } }),
    login: (args) => args.success({ code: 'user-code' }),
    showModal: (args) => args.success({ confirm: true }),
    createOffscreenCanvas: () => ({ width: 1, height: 1 }),
    getFileSystemManager: () => ({ unlink: ({ filePath }) => removed.push(filePath) }),
    request(args) {
      const url = new URL(args.url);
      f.request(url.pathname, { method: args.method, data: args.data, headers: args.header })
        .then(async (response) => args.success({ statusCode: response.status, data: await response.json() })).catch(args.fail);
    },
    uploadFile(args) {
      const id = /tasks\/([a-f0-9]{32})\/file$/.exec(args.url)[1];
      f.upload(args.header.Authorization.slice(7), id)
        .then(async (response) => args.success({ statusCode: response.status, data: JSON.stringify(await response.json()) })).catch(args.fail);
    },
  };
  const settings = { backend: 'server', apiBaseUrl: 'https://images.example.test' };
  const module = { exports: {} };
  const source = await fs.readFile(require.resolve('../miniprogram/utils/content-safety'), 'utf8');
  vm.runInNewContext(source, { module, wx: platform, setTimeout, clearTimeout, setInterval, clearInterval,
    require: (name) => name.includes('config') ? settings : name.includes('safety-api') ? { createTransport }
      : { processImages: async () => [{ path: '/sample.jpg', size: jpeg.length }] },
  });
  const image = { path: '/input.jpg', width: 10, height: 10, size: jpeg.length };
  await module.exports.checkImages([image]);
  module.exports.assertApproved([image]);
  assert.deepEqual(removed, ['/sample.jpg']);
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
});
