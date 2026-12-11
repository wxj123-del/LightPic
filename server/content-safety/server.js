const http = require('node:http');
const { handleHttp } = require('../../cloudfunctions/imgSecCheck/wechat-callback');
const { readConfig, CALLBACK_PATH, UPSTREAM } = require('../../cloudrun/content-safety/server');

const MAX_BODY = 256 * 1024;

async function readBody(request) {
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
  return Buffer.concat(chunks).toString('utf8');
}

async function forward(url, event, fetchImpl) {
  const options = { method: event.httpMethod, redirect: 'error', signal: AbortSignal.timeout(3500) };
  if (event.httpMethod === 'POST') Object.assign(options, { headers: { 'Content-Type': 'application/json' }, body: event.body });
  const response = await fetchImpl(UPSTREAM + url.search, options);
  if (response.status !== 200) { await response.body?.cancel(); throw new Error('upstream status'); }
  let body = '';
  for await (const chunk of response.body) {
    body += Buffer.from(chunk).toString('utf8');
    if (body.length > 1024) throw new Error('upstream body');
  }
  const expected = event.httpMethod === 'GET' ? event.queryStringParameters.echostr : 'success';
  if (body !== expected) throw new Error('upstream response');
  return body;
}

function createServer({ config = readConfig(), fetchImpl = fetch, now = Date.now,
  log = (entry) => console.log(JSON.stringify(entry)) } = {}) {
  let active = 0;
  const server = http.createServer(async (request, response) => {
    const reply = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(body);
    };
    let url;
    try {
      if (!request.url || request.url.length > 4096) throw new Error('invalid url');
      url = new URL(request.url, 'http://localhost');
    } catch (_) { reply(400, 'invalid request'); return; }
    if (url.pathname === '/healthz' && request.method === 'GET' && !url.search) { reply(200, 'ok'); return; }
    if (url.pathname !== CALLBACK_PATH) { reply(404, 'not found'); return; }
    if (!['GET', 'POST'].includes(request.method)) { reply(405, 'method not allowed'); return; }
    if (!config.configured) { reply(503, 'not configured'); return; }
    const query = Object.fromEntries(url.searchParams);
    if (Array.from(url.searchParams).length !== Object.keys(query).length) { reply(400, 'invalid request'); return; }
    if (active >= 4) { reply(503, 'retry'); return; }
    active += 1;
    let action = 'rejected';
    try {
      const event = { httpMethod: request.method, queryStringParameters: query };
      if (request.method === 'POST') event.body = await readBody(request);
      let payload;
      // Public requests always require the actual WeChat signature and AES envelope.
      const validated = await handleHttp(event, { ...config, callbackConfigured: config.configured }, (value) => { payload = value; }, now);
      if (validated.statusCode !== 200) { log({ action, status: validated.statusCode }); reply(validated.statusCode, validated.body); return; }
      if (request.method === 'POST') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { reply(400, 'invalid callback'); return; }
        if (payload.MsgType !== 'event' || payload.Event !== 'wxa_media_check') { reply(200, 'success'); return; }
        if (payload.appid !== config.appid) { reply(403, 'forbidden'); return; }
        if (payload.version !== 2 || typeof payload.trace_id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(payload.trace_id)
          || !Number.isInteger(payload.errcode)) { reply(400, 'invalid callback'); return; }
      }
      action = request.method === 'GET' ? 'challenge' : 'callback';
      // Acknowledge only after the existing cloud receiver has persisted the callback.
      const body = await forward(url, event, fetchImpl);
      log({ action, status: 200 });
      reply(200, body);
    } catch (error) {
      const status = [400, 403, 413, 415].includes(error.status) ? error.status : 503;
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
  server.listen(Number(process.env.PORT) || 8080, '0.0.0.0', () => console.log('LightPic public callback service listening'));
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10000).unref();
  });
}

module.exports = { createServer, readConfig, CALLBACK_PATH, UPSTREAM, MAX_BODY };
