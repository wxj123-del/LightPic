function failure(providerCode) { return Object.assign(new Error('WECHAT_SERVICE_ERROR'), { code: 'SERVICE_ERROR', providerCode }); }

function createWechat({ config, fetchImpl = fetch, now = Date.now, delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = () => {} }) {
  let cached;
  let tokenRequest;
  async function json(url, options = {}) {
    const response = await fetchImpl(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) { await response.body?.cancel(); throw failure(); }
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 65536) throw failure();
      chunks.push(chunk);
    }
    let data;
    try { data = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { throw failure(); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw failure();
    return data;
  }
  async function codeToSession(code) {
    if (typeof code !== 'string' || !/^[\x21-\x7e]{1,512}$/.test(code)) throw failure();
    const query = new URLSearchParams({ appid: config.appid, secret: config.appSecret, js_code: code, grant_type: 'authorization_code' });
    const result = await json(`https://api.weixin.qq.com/sns/jscode2session?${query}`);
    if (result.errcode !== undefined && result.errcode !== 0 || typeof result.openid !== 'string'
      || !/^[a-zA-Z0-9_-]{1,128}$/.test(result.openid)) throw failure(result.errcode);
    return { openid: result.openid };
  }
  async function getAccessToken() {
    if (cached && cached.expires > now()) return cached.token;
    if (!tokenRequest) tokenRequest = (async () => {
      const result = await json('https://api.weixin.qq.com/cgi-bin/stable_token', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credential', appid: config.appid, secret: config.appSecret, force_refresh: false }) });
      if (result.errcode !== undefined && result.errcode !== 0 || typeof result.access_token !== 'string'
        || result.access_token.length < 10 || result.access_token.length > 2048
        || !Number.isInteger(result.expires_in) || result.expires_in < 1 || result.expires_in > 7200) throw failure(result.errcode);
      cached = { token: result.access_token, expires: now() + result.expires_in * 1000 - Math.min(60000, result.expires_in * 500) };
      return cached.token;
    })().finally(() => { tokenRequest = null; });
    return tokenRequest;
  }
  async function check(kind, body) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getAccessToken();
      const result = await json(`https://api.weixin.qq.com/wxa/${kind}?${new URLSearchParams({ access_token: token })}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!Number.isInteger(result.errcode)) throw failure();
      if (attempt === 0 && [40001, 40014, 42001].includes(result.errcode)) { cached = null; await delay(1000); continue; }
      if (result.errcode !== 0) log({ action: kind, providerCode: result.errcode });
      return { errCode: result.errcode, traceId: result.trace_id, result: result.result };
    }
    throw failure();
  }
  return {
    codeToSession, getAccessToken,
    mediaCheckAsync: (input) => check('media_check_async', { media_url: input.mediaUrl, media_type: 2, version: 2, scene: 4, openid: input.openid }),
    msgSecCheck: (input) => check('msg_sec_check', { content: input.content, version: 2, scene: 4, openid: input.openid }),
  };
}

module.exports = { createWechat };
