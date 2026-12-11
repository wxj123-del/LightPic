const http = require('node:http');
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { isIP } = require('node:net');
const { handleHttp } = require('../../cloudfunctions/imgSecCheck/wechat-callback');
const { MAX_BYTES } = require('../../cloudfunctions/imgSecCheck/service');

const PREFIX = '/content-safety/v1';
const CALLBACK = '/content-safety/callback';
const STATUSES = { INVALID_INPUT: 400, INVALID_IMAGE: 400, INVALID_FILE: 400, NOT_FOUND: 404,
  UNAUTHORIZED: 401, TOO_LARGE: 413, RATE_LIMITED: 429, CANCELLED: 409, NOT_CONFIGURED: 503,
  USER_IMAGE_QUOTA: 429, USER_TEXT_QUOTA: 429, GLOBAL_QUOTA: 429 };
const MESSAGES = { UNAUTHORIZED: '登录已过期，请重试', HTTPS_REQUIRED: '请使用安全连接',
  INVALID_INPUT: '请求参数无效', INVALID_IMAGE: '图片文件无效', INVALID_FILE: '图片文件无效',
  NOT_FOUND: '检测任务不存在或已过期', TOO_LARGE: '检测图片超过大小限制',
  RATE_LIMITED: '检测服务繁忙，请稍后重试', CANCELLED: '检测已取消',
  NOT_CONFIGURED: '图片检测服务尚未配置完成', SERVICE_ERROR: '检测服务暂时不可用，请稍后重试' };
function failure(code) { return Object.assign(new Error(code), { code }); }

async function readBody(request, maximum) {
  if (Number(request.headers['content-length']) > maximum) throw failure('TOO_LARGE');
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maximum) throw failure('TOO_LARGE');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
async function jsonBody(request, allowed) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw failure('INVALID_INPUT');
  let value;
  try { value = JSON.parse((await readBody(request, 8192)).toString('utf8')); }
  catch (error) { throw error.code === 'TOO_LARGE' ? error : failure('INVALID_INPUT'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw failure('INVALID_INPUT');
  return value;
}

function createServer({ runtime, now = Date.now, log = (entry) => console.log(JSON.stringify(entry)) }) {
  const { config } = runtime;
  const limits = new Map();
  let active = 0, uploading = 0;
  function admitted(ip, login) {
    const key = (login ? 'login:' : 'request:') + ip;
    let value = limits.get(key);
    if (!value || value.expires <= now()) {
      if (limits.size >= 5000) {
        for (const [id, entry] of limits) if (entry.expires <= now()) limits.delete(id);
        if (limits.size >= 5000 && !limits.has(key)) return false;
      }
      value = { count: 0, expires: now() + 60000 }; limits.set(key, value);
    }
    value.count += 1;
    return value.count <= (login ? 10 : 300);
  }
  const server = http.createServer(async (request, response) => {
    let action = 'request';
    const reply = (status, data, plain = false) => {
      response.writeHead(status, { 'Content-Type': plain ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
        'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
      response.end(plain ? data : JSON.stringify(data));
    };
    const reject = (code, status = STATUSES[code] || 503) => reply(status, { status: 'error', code, message: MESSAGES[code] || MESSAGES.SERVICE_ERROR });
    let url;
    try {
      if (!request.url || request.url.length > 4096) throw failure('INVALID_INPUT');
      url = new URL(request.url, 'http://localhost');
      if (new Set(url.searchParams.keys()).size !== Array.from(url.searchParams).length) throw failure('INVALID_INPUT');
    } catch (_) { reject('INVALID_INPUT'); return; }
    if (request.method === 'GET' && url.pathname === '/healthz') { reply(200, { status: 'ok', mode: 'standalone' }); return; }
    if (request.method === 'GET' && url.pathname === '/readyz') {
      reply(config.ready ? 200 : 503, { ready: config.ready, mode: 'standalone', missing: config.missing }); return;
    }
    let ip = request.socket.remoteAddress || 'unknown';
    if (config.trustProxy && isIP(request.headers['x-real-ip'] || '')) ip = request.headers['x-real-ip'];
    if (!admitted(ip, url.pathname === PREFIX + '/sessions')) { reject('RATE_LIMITED'); return; }
    if (active >= 16) { reject('RATE_LIMITED'); return; }
    active += 1;
    try {
      if (url.pathname === CALLBACK) {
        action = 'callback';
        if (!['GET', 'POST'].includes(request.method)) { reply(405, 'method not allowed', true); return; }
        const event = { httpMethod: request.method, queryStringParameters: Object.fromEntries(url.searchParams) };
        if (request.method === 'POST') {
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] || '')) throw failure('INVALID_INPUT');
          event.body = (await readBody(request, 256 * 1024)).toString('utf8');
        }
        const result = await handleHttp(event, config, runtime.service.receiveCallback, now);
        log({ action, status: result.statusCode });
        reply(result.statusCode, result.body, true); return;
      }
      const secure = request.socket.encrypted || config.trustProxy && request.headers['x-forwarded-proto'] === 'https';
      if (url.pathname.startsWith('/content-safety/media/')) {
        action = 'media';
        if (!secure) { reject('HTTPS_REQUIRED', 426); return; }
        if (!['GET', 'HEAD'].includes(request.method)) { reject('INVALID_INPUT', 405); return; }
        let file;
        try { file = await runtime.files.resolveMedia(url); }
        catch (_) { reject('INVALID_FILE', 403); return; }
        response.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': file.size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        if (request.method === 'HEAD') response.end();
        else await pipeline(fs.createReadStream(file.path), response);
        return;
      }
      if (!url.pathname.startsWith(PREFIX + '/')) { reject('NOT_FOUND'); return; }
      if (!secure) { reject('HTTPS_REQUIRED', 426); return; }
      if (!config.ready) { reject('NOT_CONFIGURED'); return; }
      if (url.pathname === PREFIX + '/sessions' && request.method === 'POST') {
        action = 'login';
        const data = await jsonBody(request, ['code']);
        if (typeof data.code !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(data.code)) throw failure('INVALID_INPUT');
        const session = await runtime.login(data.code);
        reply(201, { status: 'ready', ...session }); return;
      }
      const owner = await runtime.authenticate(request.headers.authorization);
      if (!owner) { reject('UNAUTHORIZED'); return; }
      let event;
      const match = new RegExp(`^${PREFIX}/tasks/([a-f0-9]{32})(?:/(submissions|file))?$`).exec(url.pathname);
      if (url.pathname === PREFIX + '/tasks' && request.method === 'POST') {
        await jsonBody(request, []); event = { action: 'prepare' };
      } else if (url.pathname === PREFIX + '/text-checks' && request.method === 'POST') {
        const data = await jsonBody(request, ['text']); event = { action: 'text', text: data.text };
      } else if (match && !match[2] && request.method === 'GET') event = { action: 'status', taskId: match[1] };
      else if (match && !match[2] && request.method === 'DELETE') {
        const data = await jsonBody(request, ['fileID']); event = { action: 'abandon', taskId: match[1], ...(data.fileID === undefined ? {} : { fileID: data.fileID }) };
      } else if (match && match[2] === 'submissions' && request.method === 'POST') {
        const data = await jsonBody(request, ['fileID']); event = { action: 'submit', taskId: match[1], fileID: data.fileID };
      } else if (match && match[2] === 'file' && request.method === 'POST') {
        action = 'upload';
        if (uploading >= 2) { reject('RATE_LIMITED'); return; }
        uploading += 1;
        let upload;
        try {
          upload = await runtime.files.beginUpload(match[1], owner);
          if (upload.existing) { request.resume(); reply(200, { status: 'ready', fileID: upload.fileID }); return; }
          const type = request.headers['content-type'] || '';
          if (!/^multipart\/form-data\s*;/i.test(type)) throw failure('INVALID_INPUT');
          const bytes = await readBody(request, MAX_BYTES + 65536);
          let form;
          try { form = await new Request('http://localhost/upload', { method: 'POST', headers: { 'Content-Type': type }, body: bytes }).formData(); }
          catch (_) { throw failure('INVALID_IMAGE'); }
          const values = Array.from(form.entries());
          if (values.length !== 1 || values[0][0] !== 'file' || !(values[0][1] instanceof File) || values[0][1].size > MAX_BYTES) throw failure('INVALID_IMAGE');
          const result = await runtime.files.finishUpload(upload, Buffer.from(await values[0][1].arrayBuffer()));
          reply(200, { status: 'ready', ...result }); return;
        } finally {
          try { if (upload && !upload.existing) await runtime.files.cancelUpload(upload); }
          finally { uploading -= 1; }
        }
      } else { reject('NOT_FOUND'); return; }
      action = event.action;
      const result = await runtime.client(event, owner);
      const status = result.status === 'error' ? STATUSES[result.code] || 503 : event.action === 'prepare' ? 201 : 200;
      log({ action, status });
      reply(status, result);
    } catch (error) {
      const code = Object.hasOwn(STATUSES, error.code) ? error.code : 'SERVICE_ERROR';
      const status = STATUSES[code] || 503;
      log({ action, status, code });
      if (response.headersSent) response.destroy(); else reject(code, status);
    } finally { active -= 1; }
  });
  server.requestTimeout = 60000;
  server.headersTimeout = 10000;
  server.setTimeout(20000, (socket) => socket.destroy());
  return server;
}

module.exports = { createServer, PREFIX, CALLBACK };
