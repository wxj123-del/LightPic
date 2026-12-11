const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createServer, readConfig, CALLBACK_PATH, UPSTREAM } = require('../cloudrun/content-safety/server');
const { handleHttp } = require('../cloudfunctions/imgSecCheck/wechat-callback');

const config = readConfig({ LIGHTPIC_APPID: 'wx1234567890abcdef', LIGHTPIC_CALLBACK_TOKEN: 'testOnlyToken',
  LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43) });
const headers = { 'content-type': 'application/json', 'x-wx-source': 'other', 'x-wx-appid': config.appid };
const callback = { MsgType: 'event', Event: 'wxa_media_check', appid: config.appid, version: 2,
  trace_id: 'real-format-trace', errcode: 0, result: { suggest: 'pass' } };

async function fixture(t, options = {}) {
  const received = [];
  const requests = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init });
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, UPSTREAM);
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal instanceof AbortSignal);
    const result = await handleHttp({ httpMethod: init.method || 'GET',
      queryStringParameters: Object.fromEntries(parsed.searchParams), body: init.body },
    { ...config, callbackConfigured: true }, (payload) => received.push(payload));
    return new Response(result.body, { status: result.statusCode });
  };
  const server = createServer({ config, fetchImpl, log: (entry) => logs.push(entry), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (payload, overrides = {}) => fetch(base + CALLBACK_PATH, {
    method: 'POST', headers, body: JSON.stringify(payload), ...overrides,
  });
  return { send, base, received, requests, logs };
}

test('CloudRun path check verifies upstream signed challenge without approving any task', async (t) => {
  const f = await fixture(t);
  const response = await f.send({ action: 'CheckContainerPath' });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'success');
  assert.equal(f.received.length, 0);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.logs, [{ action: 'check', status: 200 }]);
});

test('CloudRun path challenge remains read-only when the platform includes identity headers', async (t) => {
  const f = await fixture(t);
  const response = await f.send({ action: 'CheckContainerPath' }, {
    headers: { ...headers, 'x-wx-openid': 'platform-check', 'x-wx-appid': 'wx-other-app' },
  });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'success');
  assert.equal(f.received.length, 0);
});

test('CloudRun forwards pass, review, risky and error through the actual AES/signature receiver', async (t) => {
  const f = await fixture(t);
  for (const suggest of ['pass', 'review', 'risky', 'unknown']) {
    const response = await f.send({ ...callback, result: { suggest }, raw_detail: 'private details' });
    assert.equal(response.status, 200);
    assert.equal(f.received.at(-1).result.suggest, suggest === 'unknown' ? '' : suggest);
    assert.equal(f.received.at(-1).trace_id, callback.trace_id);
    assert.equal(f.received.at(-1).raw_detail, undefined);
  }
  assert.equal((await f.send({ ...callback, errcode: -1008 })).status, 200);
  assert.equal(f.received.at(-1).errcode, -1008);
  assert.ok(f.requests.every(({ init }) => !init.body.includes(callback.trace_id)));
  assert.ok(!JSON.stringify(f.logs).includes(callback.trace_id));
});

test('CloudRun accepts private pushes without a source header and rejects client identities', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.send(callback, { headers: { 'content-type': 'application/json' } })).status, 200);
  for (const input of [
    { ...headers, 'x-wx-source': 'wx_client' },
    { ...headers, 'x-wx-source': 'wx_web' },
    { ...headers, 'x-wx-source': 'wx_trigger' },
    { ...headers, 'x-wx-openid': 'client-user' },
    { ...headers, 'x-wx-from-openid': 'shared-client' },
    { ...headers, 'x-wx-appid': 'wx0000000000000000' },
    { ...headers, 'x-wx-from-appid': 'wx0000000000000000' },
  ]) assert.equal((await f.send(callback, { headers: input })).status, 403);
  assert.equal((await f.send({ ...callback, appid: 'wx0000000000000000' })).status, 403);
  assert.equal(f.requests.length, 1);
});

test('CloudRun requires the source header when public access mode is enabled', async (t) => {
  const f = await fixture(t, { config: { ...config, publicAccess: true } });
  assert.equal((await f.send(callback, { headers: { 'content-type': 'application/json' } })).status, 403);
  assert.equal((await f.send(callback)).status, 200);
});

test('CloudRun rejects malformed and oversized callbacks, and ignores unrelated events', async (t) => {
  const f = await fixture(t);
  for (const body of ['{bad json', 'null', '[]']) assert.equal((await f.send(null, { body })).status, 400);
  for (const payload of [{ ...callback, trace_id: '../invalid' }, { ...callback, version: 1 }, { ...callback, errcode: '0' }]) {
    assert.equal((await f.send(payload)).status, 400);
  }
  assert.equal((await f.send(callback, { headers: { ...headers, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await f.send({ value: 'x'.repeat(256 * 1024) })).status, 413);
  assert.equal((await f.send({ MsgType: 'text', Content: 'ordinary message' })).status, 200);
  assert.equal(f.requests.length, 0);
});

test('CloudRun never acknowledges upstream errors or misleading success responses', async (t) => {
  for (const fail of [
    async () => new Response('retry', { status: 503 }),
    async () => new Response('not configured', { status: 200 }),
    async () => new Response('success', { status: 302 }),
    async () => new Response('x'.repeat(2048), { status: 200 }),
    async () => { throw new Error('network failure'); },
  ]) {
    const f = await fixture(t, { fetchImpl: fail });
    assert.equal((await f.send(callback)).status, 503);
    assert.equal((await f.send({ action: 'CheckContainerPath' })).status, 503);
  }
});

test('CloudRun missing configuration keeps callbacks closed but allows container health checks', async (t) => {
  const f = await fixture(t, { config: readConfig({}) });
  assert.equal((await f.send(callback)).status, 503);
  assert.equal((await fetch(f.base + '/healthz')).status, 200);
  assert.equal((await fetch(f.base + '/missing')).status, 404);
  assert.equal((await fetch(f.base + CALLBACK_PATH)).status, 405);
  assert.equal(f.requests.length, 0);
});

test('CloudRun limits simultaneous forwards and releases capacity after failures', async (t) => {
  const release = [];
  const f = await fixture(t, { fetchImpl: () => new Promise((resolve) => release.push(resolve)) });
  const inFlight = Array.from({ length: 4 }, () => f.send(callback));
  const deadline = Date.now() + 1500;
  while (release.length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(release.length, 4);
  assert.equal((await f.send(callback)).status, 503);
  for (const resolve of release) resolve(new Response('retry', { status: 503 }));
  for (const response of await Promise.all(inFlight)) assert.equal(response.status, 503);
  assert.equal((await f.send({ MsgType: 'text' })).status, 200);
});
