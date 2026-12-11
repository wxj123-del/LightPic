const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { once } = require('node:events');
const { createServer, readConfig, CALLBACK_PATH, UPSTREAM, MAX_BODY } = require('../server/content-safety/server');
const { handleHttp, signature } = require('../cloudfunctions/imgSecCheck/wechat-callback');

const config = readConfig({ LIGHTPIC_APPID: 'wx1234567890abcdef', LIGHTPIC_CALLBACK_TOKEN: 'testOnlyToken',
  LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43) });
const callback = { MsgType: 'event', Event: 'wxa_media_check', appid: config.appid, version: 2,
  trace_id: 'test-private-trace', errcode: 0, result: { suggest: 'pass' } };

function encrypted(payload, overrides = {}) {
  const message = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4); length.writeUInt32BE(message.length);
  const plain = Buffer.concat([crypto.randomBytes(16), length, message, Buffer.from(overrides.appid || config.appid)]);
  const padding = 32 - plain.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); cipher.setAutoPadding(false);
  const body = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
  const timestamp = overrides.timestamp || String(Math.floor(Date.now() / 1000));
  const nonce = 'local-test-nonce';
  const query = new URLSearchParams({ timestamp, nonce, encrypt_type: 'aes', msg_signature: signature(config.token, timestamp, nonce, body) });
  return { query, body: JSON.stringify({ Encrypt: body }) };
}

async function fixture(t, options = {}) {
  const received = [], requests = [], logs = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, UPSTREAM);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const result = await handleHttp({ httpMethod: init.method, queryStringParameters: Object.fromEntries(parsed.searchParams), body: init.body },
      { ...config, callbackConfigured: true }, (payload) => received.push(payload));
    return new Response(result.body, { status: result.statusCode });
  };
  const server = createServer({ config, fetchImpl, log: (entry) => logs.push(entry), ...options });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (payload = callback, overrides = {}, envelopeOptions) => {
    const input = encrypted(payload, envelopeOptions);
    return fetch(`${base}${CALLBACK_PATH}?${input.query}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: input.body, ...overrides,
    });
  };
  return { base, send, received, requests, logs };
}

test('VM callbacks require the real signature and AES; forged platform headers grant no trust', async (t) => {
  const f = await fixture(t);
  for (const headers of [{ 'content-type': 'application/json' }, {
    'content-type': 'application/json', 'x-wx-source': 'other', 'x-wx-appid': config.appid,
  }]) {
    const response = await fetch(f.base + CALLBACK_PATH, { method: 'POST', headers, body: JSON.stringify(callback) });
    assert.equal(response.status, 403);
  }
  const valid = encrypted(callback);
  valid.query.set('msg_signature', '0'.repeat(40));
  assert.equal((await fetch(`${f.base}${CALLBACK_PATH}?${valid.query}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: valid.body,
  })).status, 403);
  assert.equal(f.requests.length, 0);
  assert.equal(f.received.length, 0);
});

test('VM callbacks preserve pass, review, risky and errors through the existing durable receiver', async (t) => {
  const f = await fixture(t);
  for (const suggest of ['pass', 'review', 'risky', 'unknown']) {
    assert.equal((await f.send({ ...callback, result: { suggest } })).status, 200);
    assert.equal(f.received.at(-1).result.suggest, suggest);
  }
  assert.equal((await f.send({ ...callback, errcode: -1008 })).status, 200);
  assert.equal(f.received.at(-1).errcode, -1008);
  assert.ok(f.requests.every(({ init }) => !init.body.includes(callback.trace_id)));
  assert.ok(!JSON.stringify(f.logs).includes(callback.trace_id));
});

test('VM signed challenges also require the upstream to echo the exact challenge', async (t) => {
  const f = await fixture(t);
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = 'challenge-nonce';
  const query = new URLSearchParams({ timestamp, nonce, echostr: 'verified-challenge', signature: signature(config.token, timestamp, nonce) });
  const response = await fetch(`${f.base}${CALLBACK_PATH}?${query}`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'verified-challenge');
  assert.equal(f.requests.length, 1);
  assert.equal(f.received.length, 0);
  query.append('timestamp', timestamp);
  assert.equal((await fetch(`${f.base}${CALLBACK_PATH}?${query}`)).status, 400);
  assert.equal(f.requests.length, 1);
});

test('VM rejects stale, tampered, wrong-app and malformed encrypted events without forwarding', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send(callback, {}, { timestamp: '1000000000' })).status, 403);
  assert.equal((await f.send(callback, {}, { appid: 'wx0000000000000000' })).status, 403);
  assert.equal((await f.send({ ...callback, appid: 'wx0000000000000000' })).status, 403);
  for (const payload of [null, [], { ...callback, version: 1 }, { ...callback, trace_id: '../invalid' }, { ...callback, errcode: '0' }]) {
    assert.equal((await f.send(payload)).status, 400);
  }
  assert.equal(f.requests.length, 0);
  assert.equal((await f.send({ MsgType: 'text', Content: 'ignored event' })).status, 200);
  assert.equal(f.requests.length, 0);
});

test('VM never acknowledges upstream failure, redirects, timeouts or misleading success', async (t) => {
  for (const fetchImpl of [
    async () => new Response('retry', { status: 503 }),
    async () => new Response('not configured', { status: 200 }),
    async () => new Response('success', { status: 302 }),
    async () => new Response('x'.repeat(2048), { status: 200 }),
    async () => { throw new Error('private upstream diagnostics'); },
  ]) {
    const f = await fixture(t, { fetchImpl });
    const response = await f.send();
    assert.equal(response.status, 503);
    assert.equal(await response.text(), 'retry');
    assert.ok(!JSON.stringify(f.logs).includes('private upstream diagnostics'));
  }
});

test('VM bounds bodies and routes, and missing configuration remains closed', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send(callback, { body: 'x'.repeat(MAX_BODY + 1) })).status, 413);
  assert.equal((await f.send(callback, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await fetch(f.base + '/missing')).status, 404);
  assert.equal((await fetch(f.base + CALLBACK_PATH, { method: 'PUT' })).status, 405);
  const unavailable = await fixture(t, { config: readConfig({}) });
  assert.equal((await unavailable.send()).status, 503);
  assert.equal((await fetch(unavailable.base + '/healthz')).status, 200);
  assert.equal(unavailable.requests.length, 0);
});

test('VM concurrent forwards stay bounded and do not acknowledge before persistence', async (t) => {
  const release = [];
  const f = await fixture(t, { fetchImpl: () => new Promise((resolve) => release.push(resolve)) });
  const requests = Array.from({ length: 4 }, () => f.send());
  const deadline = Date.now() + 1500;
  while (release.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(release.length, 4);
  assert.equal((await f.send()).status, 503);
  for (const resolve of release) resolve(new Response('success'));
  for (const response of await Promise.all(requests)) assert.equal(response.status, 200);
  assert.equal((await f.send({ MsgType: 'text' })).status, 200);
});
