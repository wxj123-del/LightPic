const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const https = require('node:https');
const { EventEmitter } = require('node:events');
const { createService, createCloudStore, readConfig, resultStatus, inspectMedia, TASKS, CALLBACKS, QUOTAS, DAILY_IMAGE_LIMIT, DAILY_TEXT_LIMIT, GLOBAL_CALL_LIMIT, RATE_INTERVAL, RATE_LEASE_TTL, TTL, MAX_BYTES } = require('../cloudfunctions/imgSecCheck/service');
const memoryCloudDb = require('./helpers/memory-cloud-db');
const { handleHttp, signature, decryptMessage } = require('../cloudfunctions/imgSecCheck/wechat-callback');

const environment = 'test-environment';
const appid = 'wx1234567890abcdef';
const config = readConfig({ LIGHTPIC_APPID: appid, LIGHTPIC_ENV_ID: environment,
  LIGHTPIC_CALLBACK_TOKEN: 'testOnlyCallbackToken', LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43), LIGHTPIC_SAFETY_READY: 'true' });
const context = { OPENID: 'owner-one', APPID: appid, ENV: environment, SOURCE: 'wx_client' };
const epoch = 1800000000000;

function memoryStore() {
  const { db, data } = memoryCloudDb([TASKS, CALLBACKS, QUOTAS]);
  data[QUOTAS].set('global', { _id: 'global', calls: 0, nextAt: 0, leaseId: '', leaseExpiresAt: 0 });
  return Object.assign(createCloudStore(db), { data, db });
}

function fixture(options = {}) {
  const store = options.store || memoryStore();
  let sequence = options.sequence || 0;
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
  const call = async (event, identity = context) => {
    await store.recordInvocation();
    return service.client(event, identity);
  };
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

test('server safety enforces daily per-user image and text limits before calling WeChat', async () => {
  const f = fixture();
  for (let index = 0; index < DAILY_IMAGE_LIMIT; index += 1) assert.equal((await f.call({ action: 'prepare' })).status, 'ready');
  const imageLimit = await f.call({ action: 'prepare' });
  assert.deepEqual(imageLimit, { status: 'error', code: 'USER_IMAGE_QUOTA', message: '今日图片检测次数已用完，请明天再试' });
  assert.equal(f.store.data[TASKS].size, DAILY_IMAGE_LIMIT);

  const text = fixture();
  for (let index = 0; index < DAILY_TEXT_LIMIT; index += 1) {
    text.setTime(epoch + index * RATE_INTERVAL);
    assert.equal((await text.call({ action: 'text', text: 'LightPic' })).status, 'pass');
  }
  const textLimit = await text.call({ action: 'text', text: 'LightPic' });
  assert.deepEqual(textLimit, { status: 'error', code: 'USER_TEXT_QUOTA', message: '今日文字检测次数已用完，请明天再试' });
  assert.equal(text.calls.text.length, DAILY_TEXT_LIMIT);
});

test('server safety stops new moderation when the global safety budget is exhausted', async () => {
  const f = fixture();
  f.store.data[QUOTAS].get('global').calls = GLOBAL_CALL_LIMIT;
  assert.deepEqual(await f.call({ action: 'prepare' }), { status: 'error', code: 'GLOBAL_QUOTA', message: '免费版检测额度已用完，请稍后再试' });
  assert.deepEqual(await f.call({ action: 'text', text: 'LightPic' }), { status: 'error', code: 'GLOBAL_QUOTA', message: '免费版检测额度已用完，请稍后再试' });
  assert.equal((await f.call({ action: 'prepare' }, { ...context, OPENID: 'owner-two' })).code, 'GLOBAL_QUOTA');
  assert.equal(f.calls.media.length, 0);
  assert.equal(f.calls.text.length, 0);
});

test('global quota exhaustion does not strand an existing task', async () => {
  const f = fixture(); const task = await f.prepare();
  f.store.data[QUOTAS].get('global').calls = GLOBAL_CALL_LIMIT;
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'ready');
  assert.equal((await f.call({ action: 'abandon', taskId: task.taskId, fileID: task.fileID })).code, 'CANCELLED');
});

test('production quota transactions cap concurrent preparations across service instances and count denials', async () => {
  const first = fixture();
  const second = fixture({ store: Object.assign(createCloudStore(first.store.db), { data: first.store.data }), sequence: 100 });
  const results = await Promise.all(Array.from({ length: 30 }, (_, index) => (index % 2 ? first : second).call({ action: 'prepare' })));
  assert.equal(results.filter((result) => result.status === 'ready').length, DAILY_IMAGE_LIMIT);
  assert.equal(results.filter((result) => result.code === 'USER_IMAGE_QUOTA').length, 10);
  assert.equal(first.store.data[QUOTAS].get('global').calls, 30);
  assert.equal((await first.call({ action: 'invalid' })).code, 'INVALID_INPUT');
  assert.equal(first.store.data[QUOTAS].get('global').calls, 31);
});

test('daily limits use trusted identity and reset at Beijing midnight without refunding cancellation', async () => {
  const f = fixture();
  const beforeMidnight = Date.parse('2026-09-13T15:59:59.000Z');
  f.setTime(beforeMidnight);
  for (let index = 0; index < DAILY_IMAGE_LIMIT; index += 1) {
    const task = await f.prepare();
    assert.equal((await f.call({ action: 'abandon', taskId: task.taskId })).code, 'CANCELLED');
  }
  assert.equal((await f.call({ action: 'prepare', OPENID: 'forged', day: 'tomorrow' })).code, 'USER_IMAGE_QUOTA');
  assert.equal((await f.call({ action: 'prepare' }, { ...context, OPENID: 'owner-two' })).status, 'ready');
  f.setTime(beforeMidnight + 999);
  assert.equal((await f.call({ action: 'prepare' })).code, 'USER_IMAGE_QUOTA');
  f.setTime(beforeMidnight + 1000);
  assert.equal((await f.call({ action: 'prepare' })).status, 'ready');
  assert.equal(f.store.data[QUOTAS].size, 4);
});

test('concurrent text requests share a single lease across instances and only the admitted request uses daily quota', async () => {
  const first = fixture();
  const second = fixture({ store: Object.assign(createCloudStore(first.store.db), { data: first.store.data }), sequence: 100 });
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) => (index % 2 ? first : second).call({ action: 'text', text: 'hello' })));
  assert.equal(results.filter((result) => result.status === 'pass').length, 1);
  assert.equal(results.filter((result) => result.code === 'RATE_LIMITED').length, 11);
  const user = Array.from(first.store.data[QUOTAS].values()).find((entry) => entry._id !== 'global');
  assert.equal(user.texts, 1);
  second.setTime(epoch + RATE_INTERVAL - 1);
  assert.equal((await second.call({ action: 'text', text: 'hello' })).code, 'RATE_LIMITED');
  second.setTime(epoch + RATE_INTERVAL);
  assert.equal((await second.call({ action: 'text', text: 'hello' })).status, 'pass');
});

test('images and text share the rate limit; image retries reuse the upload and daily reservation', async () => {
  const f = fixture(); const task = await f.prepare();
  await f.call({ action: 'text', text: 'hello' });
  const event = { action: 'submit', taskId: task.taskId, fileID: task.fileID };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const result = await f.call(event);
    assert.equal(result.code, 'RATE_LIMITED');
    assert.equal(result.retryAfterMs, RATE_INTERVAL);
  }
  assert.equal(f.calls.inspected.length, 0, 'rate denials do not download the sample');
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'ready');
  f.setTime(epoch + RATE_INTERVAL);
  assert.equal((await f.call(event)).status, 'pending');
  assert.equal(f.calls.media.length, 1);
  assert.equal((await f.call({ action: 'text', text: 'hello' })).code, 'RATE_LIMITED');
  const user = Array.from(f.store.data[QUOTAS].values()).find((entry) => entry._id !== 'global');
  assert.equal(user.images, 1);
  assert.equal(user.texts, 1);
});

test('slow image calls hold the shared lease and start a cooldown on completion', async () => {
  const f = fixture(); const task = await f.prepare();
  let finish;
  f.cloud.openapi.security.mediaCheckAsync = () => new Promise((resolve) => { finish = resolve; });
  const running = f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID });
  while (!finish) await new Promise(setImmediate);
  f.setTime(epoch + 10000);
  assert.equal((await f.call({ action: 'text', text: 'hello' })).code, 'RATE_LIMITED');
  finish({ errCode: 0, traceId: 'slow-image' });
  await running;
  assert.equal((await f.call({ action: 'text', text: 'hello' })).code, 'RATE_LIMITED');
  f.setTime(epoch + 10000 + RATE_INTERVAL);
  assert.equal((await f.call({ action: 'text', text: 'hello' })).status, 'pass');
});

test('expired leases recover after a crash and a stale release cannot unlock a newer lease', async () => {
  const store = memoryStore();
  const lease = { owner: context.OPENID, action: 'submit', timestamp: epoch, leaseId: 'a'.repeat(32) };
  assert.equal((await store.reserveQuota(lease)).allowed, true);
  assert.equal((await store.reserveQuota({ ...lease, timestamp: epoch + RATE_LEASE_TTL })).code, 'RATE_LIMITED');
  const nextTime = epoch + RATE_LEASE_TTL + RATE_INTERVAL;
  assert.equal((await store.reserveQuota({ ...lease, timestamp: nextTime, leaseId: 'b'.repeat(32) })).allowed, true);
  await store.releaseRate(lease.leaseId, nextTime);
  assert.equal(store.data[QUOTAS].get('global').leaseId, 'b'.repeat(32));
});

test('failed text calls still consume daily quota and release the lease into cooldown', async () => {
  const f = fixture();
  f.cloud.openapi.security.msgSecCheck = async () => { throw new Error('upstream unavailable'); };
  assert.equal((await f.call({ action: 'text', text: 'hello' })).code, 'SERVICE_ERROR');
  assert.equal((await f.call({ action: 'text', text: 'hello' })).code, 'RATE_LIMITED');
  assert.equal(Array.from(f.store.data[QUOTAS].values()).find((entry) => entry._id !== 'global').texts, 1);
});

test('the global cutoff preserves submission, callbacks, cleanup and counting beyond the threshold', async () => {
  const f = fixture(); const task = await f.prepare();
  f.store.data[QUOTAS].get('global').calls = GLOBAL_CALL_LIMIT - 1;
  assert.equal((await f.call({ action: 'prepare' })).code, 'GLOBAL_QUOTA');
  assert.equal((await f.call({ action: 'submit', taskId: task.taskId, fileID: task.fileID })).status, 'pending');
  await f.service.receiveCallback(callback('trace-1'));
  assert.equal((await f.call({ action: 'status', taskId: task.taskId })).status, 'pass');
  f.setTime(epoch + TTL + 1);
  await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: environment });
  assert.equal(f.store.data[TASKS].size, 0);
  assert.equal(f.store.data[CALLBACKS].size, 0);
  assert.equal(f.store.data[QUOTAS].get('global').calls, GLOBAL_CALL_LIMIT + 2);
});

test('quota cleanup removes old daily records while preserving current users and the lifetime counter', async () => {
  const f = fixture();
  await f.prepare();
  const old = Array.from(f.store.data[QUOTAS].values()).find((entry) => entry._id !== 'global');
  f.setTime(old.expiresAt);
  await f.prepare();
  await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: environment });
  assert.equal(f.store.data[QUOTAS].has(old._id), false);
  assert.equal(f.store.data[QUOTAS].size, 2);
  assert.equal(f.store.data[QUOTAS].get('global').calls, 2);
});

test('missing counters initialize once while corrupt counters fail closed without resetting the budget', async () => {
  const f = fixture();
  for (const patch of [{ calls: -1 }, { calls: '0' }, { calls: NaN }, { nextAt: -1 }, { leaseExpiresAt: null }, { expiresAt: epoch }]) {
    const previous = f.store.data[QUOTAS].get('global');
    f.store.data[QUOTAS].set('global', { ...previous, ...patch });
    assert.equal((await f.service.client({ action: 'prepare' }, context)).code, 'SERVICE_ERROR');
    f.store.data[QUOTAS].set('global', previous);
  }
  await f.prepare();
  const user = Array.from(f.store.data[QUOTAS].values()).find((entry) => entry._id !== 'global');
  user.images = '0';
  assert.equal((await f.call({ action: 'prepare' })).code, 'SERVICE_ERROR');
  const missing = fixture();
  missing.store.data[QUOTAS].delete('global');
  assert.equal((await missing.service.client({ action: 'prepare' }, context)).status, 'ready');
  assert.equal(missing.store.data[QUOTAS].get('global').calls, 0);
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
    const final = await f.call({ action: 'status', taskId: task.taskId });
    assert.equal(final.status, expected);
    if (['reject', 'review'].includes(expected)) assert.equal(final.message, '内容含违规信息');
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
    f.setTime(epoch + (['risky', 'review', 'other'].indexOf(suggest) + 1) * RATE_INTERVAL);
    f.cloud.openapi.security.msgSecCheck = async () => ({ errCode: 0, result: { suggest } });
    const result = await f.call({ action: 'text', text: 'LightPic' });
    assert.notEqual(result.status, 'pass');
    if (suggest !== 'other') assert.equal(result.message, '内容含违规信息');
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
    if (name === './service') return { readConfig: () => ({}), createCloudStore: () => ({ async recordInvocation() {} }), createService: () => ({ client: () => calls.push('client'), cleanup: () => calls.push('cleanup'), receiveCallback() {} }) };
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

test('cloud entry counts every route even after the cutoff and preserves privileged cleanup if counting fails', async () => {
  const store = memoryStore();
  let trusted = context;
  const routed = [];
  const sandbox = { exports: {}, process: { env: {} }, require(name) {
    if (name === 'wx-server-sdk') return { init() {}, getWXContext: () => trusted, database: () => store.db };
    if (name === './service') return { readConfig: () => config, createCloudStore: () => store,
      createService: () => ({ client: () => routed.push('client'), cleanup: () => routed.push('cleanup'), receiveCallback() {} }) };
    if (name === './wechat-callback') return { handleHttp: () => routed.push('http') };
    throw new Error(name);
  } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../cloudfunctions/imgSecCheck/index'), 'utf8'), sandbox);
  store.data[QUOTAS].get('global').calls = GLOBAL_CALL_LIMIT;
  await sandbox.exports.main({ action: 'invalid' });
  trusted = { SOURCE: 'wx_trigger', ENV: environment };
  await sandbox.exports.main({ Type: 'Timer', TriggerName: 'contentSafetyCleanup' });
  trusted = {};
  await sandbox.exports.main({ httpMethod: 'GET' });
  await sandbox.exports.main({ httpMethod: 'POST' });
  assert.equal((await sandbox.exports.main({ action: 'invalid' })).code, 'UNAUTHORIZED');
  assert.equal(store.data[QUOTAS].get('global').calls, GLOBAL_CALL_LIMIT + 5);
  assert.deepEqual(routed, ['client', 'cleanup', 'http', 'http']);
  store.recordInvocation = async () => { throw new Error('counter unavailable'); };
  trusted = context;
  assert.equal((await sandbox.exports.main({ action: 'prepare' })).code, 'SERVICE_ERROR');
  trusted = { SOURCE: 'wx_trigger', ENV: environment };
  await sandbox.exports.main({ Type: 'Timer', TriggerName: 'contentSafetyCleanup' });
  trusted = {};
  await sandbox.exports.main({ httpMethod: 'POST' });
  assert.deepEqual(routed.slice(-2), ['cleanup', 'http']);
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
