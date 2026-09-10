const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createService, readConfig, resultStatus, inspectMedia, TASKS, CALLBACKS, TTL, MAX_BYTES } = require('../cloudfunctions/imgSecCheck/service');
const { handleHttp, signature, decryptMessage } = require('../cloudfunctions/imgSecCheck/wechat-callback');

const environment = 'test-environment';
const appid = 'wx1234567890abcdef';
const config = readConfig({ LIGHTPIC_APPID: appid, LIGHTPIC_ENV_ID: environment,
  LIGHTPIC_CALLBACK_TOKEN: 'testOnlyCallbackToken', LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43), LIGHTPIC_SAFETY_READY: 'true' });
const context = { OPENID: 'owner-one', APPID: appid, ENV: environment, SOURCE: 'wx_client' };
const epoch = 1800000000000;

function memoryStore() {
  const data = { [TASKS]: new Map(), [CALLBACKS]: new Map() };
  const copy = (value) => value ? structuredClone(value) : null;
  return {
    data,
    async get(name, id) { return copy(data[name].get(id)); },
    async mutate(name, id, change) { const next = change(copy(data[name].get(id))); if (next) data[name].set(id, copy(next)); return copy(next); },
    async findTaskByTrace(traceId) { return copy(Array.from(data[TASKS].values()).find((task) => task.traceId === traceId)); },
    async cleanupTasks(now) { return Array.from(data[TASKS].values()).filter((task) => task.expiresAt <= now || (['pass', 'reject', 'review', 'error'].includes(task.status) && !task.cleaned)).map(copy); },
    async remove(name, id) { data[name].delete(id); },
    async removeExpiredCallbacks(now) { for (const [id, receipt] of data[CALLBACKS]) if (receipt.expiresAt <= now) data[CALLBACKS].delete(id); },
  };
}

function fixture(options = {}) {
  const store = memoryStore();
  let sequence = 0;
  let time = epoch;
  const calls = { media: [], text: [], deleted: [], urls: [], inspected: [] };
  const cloud = {
    async getTempFileURL({ fileList }) {
      calls.urls.push(fileList);
      return { fileList: [{ fileID: fileList[0].fileID, status: 0, tempFileURL: 'https://storage.example.test/signed-photo.jpg' }] };
    },
    async deleteFile({ fileList }) { calls.deleted.push(...fileList); return { fileList: fileList.map((fileID) => ({ fileID, status: 0 })) }; },
    openapi: { security: {
      async mediaCheckAsync(input) { calls.media.push(input); return { errCode: 0, traceId: `trace-${calls.media.length}` }; },
      async msgSecCheck(input) { calls.text.push(input); return { errCode: 0, result: { suggest: 'pass' } }; },
    } },
  };
  const service = createService({ cloud, store, config: options.config || config, now: () => time,
    randomId: () => (++sequence).toString(16).padStart(32, '0'), inspect: async (url) => { calls.inspected.push(url); return 1000; } });
  const call = (event, identity = context) => service.client(event, identity);
  const prepare = async () => {
    const prepared = await call({ action: 'prepare' });
    return { ...prepared, fileID: `cloud://${environment}.bucket-id/${prepared.cloudPath}` };
  };
  return { service, cloud, store, calls, call, prepare, setTime(value) { time = value; } };
}

function callback(traceId, suggest = 'pass', errcode = 0) {
  return { MsgType: 'event', Event: 'wxa_media_check', appid, version: 2, trace_id: traceId, errcode, result: { suggest } };
}

function encryptedEvent(payload, overrides = {}) {
  const plain = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4); length.writeUInt32BE(plain.length);
  const packed = Buffer.concat([Buffer.alloc(16, 9), length, plain, Buffer.from(overrides.appid || appid)]);
  const pad = 32 - packed.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); cipher.setAutoPadding(false);
  const encrypted = Buffer.concat([cipher.update(Buffer.concat([packed, Buffer.alloc(pad, pad)])), cipher.final()]).toString('base64');
  const timestamp = String(epoch / 1000);
  const nonce = 'test-nonce';
  return { httpMethod: 'POST', queryStringParameters: { encrypt_type: 'aes', timestamp, nonce, msg_signature: signature(config.token, timestamp, nonce, encrypted) }, body: JSON.stringify({ Encrypt: encrypted }) };
}

test('server safety requires a configured service and trusted user app/environment before any work', async () => {
  assert.equal(readConfig({}).ready, false);
  assert.equal(readConfig({ LIGHTPIC_SAFETY_READY: 'true' }).ready, false);
  const unavailable = fixture({ config: readConfig({}) });
  assert.equal((await unavailable.call({ action: 'prepare' })).code, 'NOT_CONFIGURED');
  const f = fixture();
  for (const identity of [{}, { ...context, APPID: 'foreign' }, { ...context, ENV: 'foreign' }, { ...context, OPENID: '../other' }]) {
    assert.equal((await f.call({ action: 'prepare' }, identity)).code, 'UNAUTHORIZED');
  }
  for (const event of [{ action: 'callback', ...callback('trace-1') }, { action: 'cleanup', Type: 'Timer' }, { action: 'prepare', httpMethod: 'GET' }]) {
    assert.equal((await f.call(event)).code, 'INVALID_INPUT');
  }
  assert.equal(f.store.data[TASKS].size, 0);
  assert.equal(f.calls.media.length, 0);
});

test('server safety isolates tasks and restricts submitted files to the owner task in the current cloud environment', async () => {
  const f = fixture(); const task = await f.prepare();
  assert.match(task.cloudPath, /^moderation\/owner-one\/[a-f0-9]{32}\.jpg$/);
  assert.equal((await f.call({ action: 'status', taskId: task.taskId }, { ...context, OPENID: 'owner-two' })).code, 'NOT_FOUND');
  for (const fileID of ['https://example.test/photo.jpg', task.fileID.replace(environment, 'other-env'), task.fileID.replace('owner-one', 'owner-two'), task.fileID + '/../../other.jpg', task.fileID.replace('.jpg', '.png')]) {
    assert.equal((await f.call({ action: 'submit', taskId: task.taskId, fileID })).code, 'INVALID_FILE');
  }
  assert.equal(f.calls.urls.length, 0);
  assert.equal(f.calls.media.length, 0);
});

test('server safety submits v2 once, remains pending without a callback, and deletes its file only after authenticated result', async () => {
  const f = fixture(); const task = await f.prepare();
  const event = { action: 'submit', taskId: task.taskId, fileID: task.fileID };
  const results = await Promise.all([f.call(event), f.call(event), f.call(event)]);
  assert.ok(results.every((result) => result.status === 'pending'));
  assert.equal(f.calls.media.length, 1);
  assert.deepEqual(f.calls.media[0], { mediaUrl: 'https://storage.example.test/signed-photo.jpg', mediaType: 2, version: 2, scene: 4, openid: context.OPENID });
  assert.equal(f.calls.urls[0][0].maxAge, 3600);
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'pending');
  assert.equal(f.calls.deleted.length, 0);
  const response = await handleHttp(encryptedEvent(callback('trace-1')), config, f.service.receiveCallback, () => epoch);
  assert.equal(response.statusCode, 200);
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'pass');
  assert.equal((await f.call(event)).status, 'pass');
  assert.equal(f.calls.media.length, 1);
  assert.deepEqual(f.calls.deleted, [task.fileID]);
});

test('server safety preserves an early callback before the submission trace is stored', async () => {
  const f = fixture(); const task = await f.prepare();
  f.cloud.openapi.security.mediaCheckAsync = async () => { await f.service.receiveCallback(callback('early')); return { errCode: 0, traceId: 'early' }; };
  const result = await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID });
  assert.equal(result.status, 'pass');
  assert.deepEqual(f.calls.deleted, [task.fileID]);
});

test('server safety never promotes risky/review/error decisions and ignores duplicate or mismatched callbacks', async () => {
  for (const [suggest, errcode, expected] of [['risky', 0, 'reject'], ['review', 0, 'review'], ['pass', -1008, 'error'], ['pass', null, 'error'], ['unknown', 0, 'error']]) {
    const f = fixture(); const task = await f.prepare();
    await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID });
    await f.service.receiveCallback({ ...callback('trace-1'), appid: 'foreign' });
    assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'pending');
    await f.service.receiveCallback(callback('trace-1', suggest, errcode));
    await f.service.receiveCallback(callback('trace-1', 'pass'));
    assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, expected);
  }
  assert.equal(resultStatus({ errCode: 0 }).status, 'error');
  assert.equal(resultStatus({ errCode: '0', result: { suggest: 'pass' } }).status, 'error');
});

test('server safety cancellation cleans uploaded files before submit and blocks late callback promotion', async () => {
  const f = fixture(); const task = await f.prepare();
  assert.equal((await f.call({ action: 'abandon', taskId: task.taskId, fileID: task.fileID })).code, 'CANCELLED');
  assert.deepEqual(f.calls.deleted, [task.fileID]);
  assert.equal((await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID })).code, 'CANCELLED');
  assert.equal(f.calls.media.length, 0);
  const pending = await f.prepare();
  let release;
  f.cloud.openapi.security.mediaCheckAsync = () => new Promise((resolve) => { release = resolve; });
  const running = f.call({ action: 'submit', taskId: pending.taskId, fileID: pending.fileID });
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  await f.call({ action: 'abandon', taskId: pending.taskId });
  release({ errCode: 0, traceId: 'cancelled-trace' });
  assert.equal((await running).code, 'CANCELLED');
  await f.service.receiveCallback(callback('cancelled-trace'));
  assert.equal((await f.call({ action: 'status', taskId: pending.taskId })).code, 'CANCELLED');
});

test('server safety expires pending jobs, retries failed deletions, and permits cleanup only for the real timer context', async () => {
  const f = fixture(); const task = await f.prepare();
  await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID });
  f.setTime(epoch + TTL + 1);
  f.cloud.deleteFile = async () => ({ fileList: [{ status: -1 }] });
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).code, 'TIMEOUT');
  assert.equal((await f.service.cleanup(context)).code, 'UNAUTHORIZED');
  assert.equal((await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: 'other' })).code, 'UNAUTHORIZED');
  await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: environment });
  assert.equal(f.store.data[TASKS].size, 1, 'retain cleanup pointer when deletion failed');
  f.cloud.deleteFile = async () => ({ fileList: [{ status: 0 }] });
  await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: environment });
  assert.equal(f.store.data[TASKS].size, 0);
});

test('server safety API, file and database failures stay closed and expose only sanitized errors', async () => {
  const f = fixture(); const task = await f.prepare();
  f.cloud.openapi.security.mediaCheckAsync = async () => { throw new Error('SECRET TOKEN https://private/image owner-one'); };
  const result = await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID });
  assert.equal(result.status, 'error');
  assert.equal(result.code, 'SERVICE_ERROR');
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.deepEqual(f.calls.deleted, [task.fileID]);
  assert.equal((await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID })).status, 'error');
  f.store.get = async () => { throw new Error('permission denied'); };
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'error');
});

test('server safety checks watermark text through msgSecCheck v2 and never accepts missing verdicts', async () => {
  const f = fixture();
  assert.equal((await f.call({ action: 'text', text: 'LightPic' })).status, 'pass');
  assert.deepEqual(f.calls.text[0], { content: 'LightPic', version: 2, scene: 4, openid: context.OPENID });
  for (const text of ['', ' ', null, 'a'.repeat(101)]) assert.equal((await f.call({ action: 'text', text })).code, 'INVALID_INPUT');
  for (const suggest of ['risky', 'review', 'other']) {
    f.cloud.openapi.security.msgSecCheck = async () => ({ errCode: 0, result: { suggest } });
    assert.notEqual((await f.call({ action: 'text', text: 'LightPic' })).status, 'pass');
  }
});

test('callback authenticates the official signature vector and handles configuration GET challenge', async () => {
  assert.equal(signature('AAAAA', '1714036504', '1514711492'), 'f464b24fc39322e44b38aa78f5edd27bd1441696');
  const query = { timestamp: String(epoch / 1000), nonce: 'nonce', echostr: 'challenge' };
  query.signature = signature(config.token, query.timestamp, query.nonce);
  const response = await handleHttp({ httpMethod: 'GET', queryStringParameters: query }, { ...config, ready: false }, () => assert.fail('GET cannot update jobs'), () => epoch);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body, 'challenge');
  assert.equal((await handleHttp({ httpMethod: 'GET', queryStringParameters: { ...query, signature: 'bad' } }, config, () => {}, () => epoch)).statusCode, 403);
});

test('callback rejects forged/plaintext/stale/tampered/AES-wrong-app requests before updating state', async () => {
  const valid = encryptedEvent(callback('trace-1'));
  const invalid = [
    { ...valid, body: JSON.stringify(callback('trace-1')) },
    { ...valid, body: '{}' },
    { ...valid, queryStringParameters: { ...valid.queryStringParameters, msg_signature: '0'.repeat(40) } },
    { ...valid, queryStringParameters: { ...valid.queryStringParameters, timestamp: '1000000000' } },
    { ...valid, queryStringParameters: { ...valid.queryStringParameters, encrypt_type: 'raw' } },
    encryptedEvent(callback('trace-1'), { appid: 'wx0000000000000000' }),
  ];
  for (const event of invalid) assert.equal((await handleHttp(event, config, () => assert.fail('untrusted callback reached service'), () => epoch)).statusCode, 403);
  const decoded = JSON.parse(valid.body).Encrypt;
  assert.deepEqual(decryptMessage(decoded, config.aesKey, appid), callback('trace-1'));
  const response = await handleHttp({ ...valid, body: Buffer.from(valid.body).toString('base64'), isBase64Encoded: true }, config, () => {}, () => epoch);
  assert.equal(response.statusCode, 200);
  assert.equal((await handleHttp(valid, config, () => { throw new Error('DB unavailable'); }, () => epoch)).statusCode, 503);
});

test('cloud entry keeps client-spoofed HTTP and timer fields out of privileged dispatch', async () => {
  const entryPath = path.join(__dirname, '../cloudfunctions/imgSecCheck/index.js');
  let trusted = { ...context };
  const calls = [];
  const sandbox = { exports: {}, process: { env: {} }, require(name) {
    if (name === 'wx-server-sdk') return { init() {}, getWXContext: () => trusted, database: () => ({}) };
    if (name === './service') return { readConfig: () => ({}), createCloudStore: () => ({}), createService: () => ({ client: () => calls.push('client'), cleanup: () => calls.push('cleanup'), receiveCallback() {} }) };
    if (name === './wechat-callback') return { handleHttp: () => calls.push('http') };
    throw new Error(name);
  } };
  vm.runInNewContext(fs.readFileSync(entryPath, 'utf8'), sandbox);
  await sandbox.exports.main({ httpMethod: 'POST', Type: 'Timer', TriggerName: 'contentSafetyCleanup' });
  assert.deepEqual(calls, ['client']);
  trusted = { SOURCE: 'wx_devtools', ENV: environment };
  assert.equal((await sandbox.exports.main({ Type: 'Timer', TriggerName: 'contentSafetyCleanup' })).code, 'UNAUTHORIZED');
  trusted = { SOURCE: 'wx_trigger', ENV: environment };
  await sandbox.exports.main({ Type: 'Timer', TriggerName: 'contentSafetyCleanup' });
  assert.deepEqual(calls, ['client', 'cleanup']);
});

test('server safety streams only bounded JPEG samples and rejects redirects, oversize bodies and read failures', async () => {
  const original = https.get;
  let scenario = {};
  let requests = 0;
  https.get = (url, options, receive) => {
    requests += 1;
    const request = new EventEmitter(); request.destroy = () => {};
    setImmediate(() => {
      const response = new EventEmitter();
      response.statusCode = scenario.status || 200;
      response.headers = scenario.headers || {};
      let stopped = false;
      response.destroy = () => { stopped = true; };
      receive(response);
      if (stopped) return;
      if (scenario.failure) { response.emit('error', new Error('network')); return; }
      for (const chunk of scenario.chunks || [Buffer.from([255]), Buffer.from([216, 255, 1, 2])]) {
        response.emit('data', chunk);
        if (stopped) return;
      }
      response.emit('end');
    });
    return request;
  };
  try {
    for (const url of ['http://host/image', 'file:///private/file', 'https://name:password@host/image']) await assert.rejects(inspectMedia(url), (error) => error.code === 'DOWNLOAD_FAILED');
    assert.equal(requests, 0);
    assert.equal(await inspectMedia('https://storage.example.test/image'), 5);
    for (const [input, code] of [
      [{ status: 302 }, 'DOWNLOAD_FAILED'], [{ headers: { 'content-length': MAX_BYTES + 1 } }, 'TOO_LARGE'],
      [{ chunks: [Buffer.alloc(MAX_BYTES), Buffer.alloc(1)] }, 'TOO_LARGE'],
      [{ chunks: [Buffer.from('not an image')] }, 'INVALID_IMAGE'], [{ failure: true }, 'DOWNLOAD_FAILED'],
    ]) { scenario = input; await assert.rejects(inspectMedia('https://storage.example.test/image'), (error) => error.code === code); }
  } finally { https.get = original; }
});
