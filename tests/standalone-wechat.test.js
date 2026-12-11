const test = require('node:test');
const assert = require('node:assert/strict');
const { createWechat } = require('../server/standalone/wechat');
const { readConfig } = require('../server/standalone/config');

const config = { appid: 'wx1234567890abcdef', appSecret: 'test-only-secret-not-real' };
const reply = (data) => new Response(JSON.stringify(data));

test('standalone WeChat login validates the real response and never exposes session keys', async () => {
  const api = createWechat({ config, fetchImpl: async (url, options) => {
    const parsed = new URL(url);
    assert.equal(parsed.origin + parsed.pathname, 'https://api.weixin.qq.com/sns/jscode2session');
    assert.equal(parsed.searchParams.get('js_code'), 'one-time-code');
    assert.equal(parsed.searchParams.get('secret'), config.appSecret);
    assert.equal(options.redirect, 'error');
    return reply({ openid: 'real-format-owner', session_key: 'private-session-key' });
  } });
  assert.deepEqual(await api.codeToSession('one-time-code'), { openid: 'real-format-owner' });
  for (const response of [{ errcode: 40029 }, {}, { openid: '../other' }, { openid: 123 }]) {
    const bad = createWechat({ config, fetchImpl: async () => reply(response) });
    await assert.rejects(bad.codeToSession('code'), { code: 'SERVICE_ERROR' });
  }
});

test('standalone stable tokens coalesce refreshes and use non-forcing official requests', async () => {
  let time = 1000, calls = 0;
  const api = createWechat({ config, now: () => time, fetchImpl: async (url, options) => {
    assert.equal(url, 'https://api.weixin.qq.com/cgi-bin/stable_token');
    const body = JSON.parse(options.body);
    assert.equal(body.force_refresh, false);
    assert.equal(body.grant_type, 'client_credential');
    calls += 1;
    return reply({ access_token: `test-token-${calls}`, expires_in: 7200 });
  } });
  const tokens = await Promise.all(Array.from({ length: 10 }, () => api.getAccessToken()));
  assert.equal(new Set(tokens).size, 1); assert.equal(calls, 1);
  time += 7200000;
  assert.equal(await api.getAccessToken(), 'test-token-2');
});

test('standalone moderation preserves official v2 fields and retries only explicit expired tokens', async () => {
  const requests = [], logs = [], waits = [];
  let securityCalls = 0, tokens = 0;
  const api = createWechat({ config, delay: async (ms) => waits.push(ms), log: (entry) => logs.push(entry), fetchImpl: async (url, options) => {
    if (url.endsWith('/stable_token')) return reply({ access_token: `test-token-${++tokens}`, expires_in: 345 });
    requests.push({ url, body: JSON.parse(options.body) });
    if (++securityCalls === 1) return reply({ errcode: 42001 });
    return reply({ errcode: 0, trace_id: 'trace-one', result: { suggest: 'review' } });
  } });
  const result = await api.mediaCheckAsync({ mediaUrl: 'https://media.example.test/sample.jpg', openid: 'owner' });
  assert.equal(result.traceId, 'trace-one'); assert.equal(result.result.suggest, 'review');
  assert.deepEqual(requests[0].body, { media_url: 'https://media.example.test/sample.jpg', media_type: 2, version: 2, scene: 4, openid: 'owner' });
  assert.deepEqual(waits, [1000]); assert.equal(tokens, 2);
  await api.msgSecCheck({ content: 'watermark', openid: 'owner' });
  assert.equal(requests.at(-1).body.content, 'watermark');
  assert.ok(!JSON.stringify(logs).includes('watermark'));
});

test('standalone WeChat malformed, oversized, redirect and network responses fail closed', async () => {
  for (const fetchImpl of [
    async () => new Response('success'), async () => new Response('x'.repeat(70000)),
    async () => new Response('{}', { status: 302 }), async () => { throw new Error('network'); },
    async () => reply({ access_token: 'token', expires_in: 7200 }),
  ]) await assert.rejects(createWechat({ config, fetchImpl }).getAccessToken());
});

test('standalone configuration stays closed without credentials, explicit readiness and an HTTPS domain', () => {
  const env = { LIGHTPIC_APPID: config.appid, LIGHTPIC_APP_SECRET: config.appSecret,
    LIGHTPIC_CALLBACK_TOKEN: 'testToken', LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43),
    LIGHTPIC_MEDIA_SIGNING_KEY: 'a'.repeat(64), LIGHTPIC_PUBLIC_ORIGIN: 'https://images.example.test', LIGHTPIC_SAFETY_READY: 'true' };
  assert.equal(readConfig(env).ready, true);
  for (const origin of ['', 'http://images.example.test', 'https://127.0.0.1', 'https://user:password@images.example.test', 'https://images.example.test/path']) {
    assert.equal(readConfig({ ...env, LIGHTPIC_PUBLIC_ORIGIN: origin }).ready, false);
  }
  assert.equal(readConfig({ ...env, LIGHTPIC_SAFETY_READY: 'false' }).ready, false);
  assert.equal(readConfig({ ...env, LIGHTPIC_IMAGE_DAILY_LIMIT: 'invalid' }).ready, false);
});
