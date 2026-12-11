const http = require('node:http');
const crypto = require('node:crypto');

const CALLBACK_PATH = '/content-safety/callback';
const UPSTREAM = 'https://cloud1-d0g00axui0c1236a1-1331714792.ap-shanghai.app.tcloudbase.com/content-safety/callback';
const MAX_BODY = 256 * 1024;

function readConfig(env = process.env) {
  const appid = env.LIGHTPIC_APPID || '';
  const token = env.LIGHTPIC_CALLBACK_TOKEN || '';
  const aesKey = env.LIGHTPIC_CALLBACK_AES_KEY || '';
  return {
    appid, token, aesKey,
    publicAccess: env.LIGHTPIC_CLOUDRUN_PUBLIC === 'true',
    configured: /^wx[a-zA-Z0-9]{16}$/.test(appid) && /^[a-zA-Z0-9]{3,32}$/.test(token)
      && /^[a-zA-Z0-9+/]{43}$/.test(aesKey),
  };
}

function signature(...parts) {
  return crypto.createHash('sha1').update(parts.sort().join('')).digest('hex');
}

function encrypt(payload, config) {
  const message = Buffer.from(JSON.stringify(payload));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(message.length);
  const packed = Buffer.concat([crypto.randomBytes(16), length, message, Buffer.from(config.appid)]);
  const padding = 32 - packed.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16));
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(Buffer.concat([packed, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
}

async function readJson(request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) {
    throw Object.assign(new Error('unsupported media'), { status: 415 });
  }
  if (Number(request.headers['content-length']) > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid object');
    return value;
  } catch (_) { throw Object.assign(new Error('invalid json'), { status: 400 }); }
}

function trustedPush(headers, appid, probe = false, publicAccess = true) {
  // Deploy with public and private domain access disabled. The WeChat gateway supplies these headers.
  // https://developers.weixin.qq.com/miniprogram/dev/wxcloudservice/wxcloudrun/src/guide/weixin/push.html
  // CloudRun's real CheckContainerPath request used "other" (2026-09-14).
  // This header is distinct from a Cloud Function's context.SOURCE.
  const source = headers['x-wx-source'];
  if (publicAccess && source !== 'other') return false;
  if (!publicAccess && source && source !== 'other') return false;
  // The platform's path check is a read-only challenge and may carry platform identity headers.
  if (probe) return true;
  // callContainer users must never be able to turn a client request into a moderation callback.
  if (headers['x-wx-openid'] || headers['x-wx-from-openid']) return false;
  return ['x-wx-appid', 'x-wx-from-appid'].every((name) => !headers[name] || headers[name] === appid);
}

async function relay(payload, config, fetchImpl) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonce = crypto.randomBytes(16).toString('hex');
  const query = new URLSearchParams({ timestamp, nonce });
  const options = { redirect: 'error', signal: AbortSignal.timeout(3500) };
  let expected;
  if (payload.action === 'CheckContainerPath') {
    expected = crypto.randomBytes(16).toString('hex');
    query.set('signature', signature(config.token, timestamp, nonce));
    query.set('echostr', expected);
  } else {
    const encrypted = encrypt(payload, config);
    query.set('encrypt_type', 'aes');
    query.set('msg_signature', signature(config.token, timestamp, nonce, encrypted));
    Object.assign(options, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Encrypt: encrypted }) });
    expected = 'success';
  }
  const response = await fetchImpl(`${UPSTREAM}?${query}`, options);
  if (response.status !== 200) { await response.body?.cancel(); throw new Error('upstream status'); }
  let body = '';
  for await (const chunk of response.body) {
    body += Buffer.from(chunk).toString('utf8');
    if (body.length > 1024) throw new Error('upstream body');
  }
  if (body !== expected) throw new Error('upstream response');
}

function createServer({ config = readConfig(), fetchImpl = fetch, log = (entry) => console.log(JSON.stringify(entry)) } = {}) {
  let active = 0;
  const server = http.createServer(async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(body);
    };
    if (request.url === '/healthz' && request.method === 'GET') { reply(200, 'ok'); return; }
    if (request.url !== CALLBACK_PATH) { reply(404, 'not found'); return; }
    if (request.method !== 'POST') { reply(405, 'method not allowed'); return; }
    if (!config.configured) { reply(503, 'not configured'); return; }
    const probe = request.url === CALLBACK_PATH && request.method === 'POST'
      && request.headers['x-wx-source'] === 'other';
    if (!probe && !trustedPush(request.headers, config.appid, false, config.publicAccess)) {
      const source = request.headers['x-wx-source'];
      log({ action: 'untrusted', status: 403, source: typeof source === 'string' && /^[a-z_]{1,40}$/.test(source) ? source : 'unknown' });
      reply(403, 'forbidden'); return;
    }
    if (active >= 4) { reply(503, 'retry'); return; }
    active += 1;
    let action = 'invalid';
    try {
      const payload = await readJson(request);
      if (payload.action === 'CheckContainerPath') action = 'check';
      else if (payload.MsgType === 'event' && payload.Event === 'wxa_media_check') {
        if (!trustedPush(request.headers, config.appid, false, config.publicAccess)) { reply(403, 'forbidden'); return; }
        if (payload.appid !== config.appid) { reply(403, 'forbidden'); return; }
        if (payload.version !== 2 || typeof payload.trace_id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(payload.trace_id)
          || !Number.isInteger(payload.errcode)) { reply(400, 'invalid callback'); return; }
        action = 'media';
      } else { reply(200, 'success'); return; }
      // Reuse the existing encrypted receiver and its durable, idempotent transaction before acknowledging WeChat.
      const message = action === 'check' ? { action: 'CheckContainerPath' } : {
        MsgType: 'event', Event: 'wxa_media_check', appid: config.appid, version: 2,
        trace_id: payload.trace_id, errcode: payload.errcode,
        result: { suggest: ['pass', 'review', 'risky'].includes(payload.result?.suggest) ? payload.result.suggest : '' },
      };
      await relay(message, config, fetchImpl);
      log({ action, status: 200 });
      reply(200, 'success');
    } catch (error) {
      const status = [400, 413, 415].includes(error.status) ? error.status : 503;
      log({ action, status });
      reply(status, status === 503 ? 'retry' : 'invalid request');
    } finally { active -= 1; }
  });
  server.requestTimeout = 10000;
  server.headersTimeout = 10000;
  server.setTimeout(10000, (socket) => socket.destroy());
  return server;
}

if (require.main === module) {
  const server = createServer();
  server.listen(Number(process.env.PORT) || 8080, '0.0.0.0', () => console.log('LightPic callback service listening'));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  });
}

module.exports = { createServer, readConfig, trustedPush, CALLBACK_PATH, UPSTREAM };
