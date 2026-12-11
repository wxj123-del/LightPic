function failure(message = '内容检测服务暂不可用，请重新检测') {
  return Object.assign(new Error(message), { code: 'UNAVAILABLE' });
}

function createTransport({ platform, config, now = Date.now }) {
  const match = /^https:\/\/([a-zA-Z0-9.-]+)\/?$/.exec(config.apiBaseUrl || '');
  const host = match && match[1].toLowerCase();
  const validHost = host && host.includes('.') && !/^\d+\.\d+\.\d+\.\d+$/.test(host)
    && host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  const base = validHost ? `https://${host}/content-safety/v1` : '';
  let session, loggingIn;
  function initialize() { return !!(base && platform && typeof platform.request === 'function' && typeof platform.login === 'function'); }
  function active(options) {
    if (options.signal && options.signal.aborted) throw Object.assign(new Error('已取消内容检测'), { code: 'CANCELLED' });
    if (!initialize()) throw failure('内容检测接口尚未配置，请联系开发者');
  }
  function bodyOf(response) {
    let body = response && response.data;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch (_) { throw failure(); } }
    if (!response || !Number.isInteger(response.statusCode) || !body || typeof body !== 'object' || Array.isArray(body)) throw failure();
    return body;
  }
  async function login(options) {
    active(options);
    if (session && session.expires > now()) return session.token;
    if (!loggingIn) loggingIn = (async () => {
      const nativeOptions = { signal: options.signal, timeout: 15000 };
      const result = await options.request(platform.login.bind(platform), {}, nativeOptions);
      if (!result || typeof result.code !== 'string' || !result.code) throw failure('微信登录失败，请重试');
      const response = await options.request(platform.request.bind(platform), { url: base + '/sessions', method: 'POST',
        header: { 'Content-Type': 'application/json' }, data: { code: result.code } }, nativeOptions);
      const body = bodyOf(response);
      if (response.statusCode < 200 || response.statusCode >= 300 || body.status !== 'ready'
        || typeof body.token !== 'string' || !/^[a-f0-9]{64}$/.test(body.token)
        || !Number.isInteger(body.expiresIn) || body.expiresIn < 120 || body.expiresIn > 7200) throw failure('微信登录验证失败，请重试');
      session = { token: body.token, expires: now() + body.expiresIn * 1000 - 60000 };
      return session.token;
    })().finally(() => { loggingIn = null; });
    const token = await loggingIn;
    active(options);
    return token;
  }
  function resultOf(response) {
    const body = bodyOf(response);
    if (typeof body.status !== 'string' || response.statusCode < 200
      || response.statusCode >= 300 && body.status !== 'error') throw failure();
    return body;
  }
  async function send(method, route, data, options) {
    active(options);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await login(options);
      const late = options.late ? (raw) => { try { options.late({ result: resultOf(raw) }); } catch (_) { /* Server cleanup owns incomplete tasks. */ } } : undefined;
      const response = await options.request(platform.request.bind(platform), { url: base + route, method,
        header: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, ...(data === undefined ? {} : { data }) }, { ...options, late });
      if (response.statusCode === 401 && attempt === 0) { session = null; continue; }
      return resultOf(response);
    }
    throw failure();
  }
  async function call(action, data = {}, options = {}) {
    if (action === 'prepare') return send('POST', '/tasks', {}, options);
    if (action === 'text') return send('POST', '/text-checks', { text: data.text }, options);
    if (!/^[a-f0-9]{32}$/.test(data.taskId || '')) throw failure();
    const route = `/tasks/${data.taskId}`;
    if (action === 'submit') return send('POST', route + '/submissions', { fileID: data.fileID }, options);
    if (action === 'status') return send('GET', route, undefined, options);
    if (action === 'abandon') return send('DELETE', route, data.fileID === undefined ? {} : { fileID: data.fileID }, options);
    throw failure();
  }
  async function upload(cloudPath, filePath, options = {}) {
    active(options);
    const path = /^moderation\/[a-zA-Z0-9_-]{1,128}\/([a-f0-9]{32})\.jpg$/.exec(cloudPath || '');
    if (!path || typeof platform.uploadFile !== 'function') throw failure();
    const normalize = (response) => {
      const body = resultOf(response);
      if (response.statusCode < 200 || response.statusCode >= 300 || body.status !== 'ready' || body.fileID !== `local://${path[1]}`) throw failure();
      return { fileID: body.fileID };
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await login(options);
      const late = options.late ? (raw) => { try { options.late(normalize(raw)); } catch (_) { /* Ignore untrusted late responses. */ } } : undefined;
      const response = await options.request(platform.uploadFile.bind(platform), { url: `${base}/tasks/${path[1]}/file`,
        filePath, name: 'file', header: { Authorization: `Bearer ${token}` } }, { ...options, late });
      if (response.statusCode === 401 && attempt === 0) { session = null; continue; }
      return normalize(response);
    }
    throw failure();
  }
  async function remove(fileID, options = {}) {
    const match = /^local:\/\/([a-f0-9]{32})$/.exec(fileID || '');
    if (match) await call('abandon', { taskId: match[1], fileID }, options);
  }
  return { initialize, call, upload, remove };
}

module.exports = { createTransport };
