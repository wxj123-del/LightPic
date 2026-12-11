const { isIP } = require('node:net');
const path = require('node:path');

function readConfig(env = process.env) {
  const appid = env.LIGHTPIC_APPID || '';
  const appSecret = env.LIGHTPIC_APP_SECRET || '';
  const token = env.LIGHTPIC_CALLBACK_TOKEN || '';
  const aesKey = env.LIGHTPIC_CALLBACK_AES_KEY || '';
  const mediaKey = env.LIGHTPIC_MEDIA_SIGNING_KEY || '';
  let publicOrigin = '';
  try {
    const url = new URL(env.LIGHTPIC_PUBLIC_ORIGIN || '');
    if (url.protocol === 'https:' && !url.username && !url.password && !url.port && url.pathname === '/'
      && !url.search && !url.hash && !isIP(url.hostname) && url.hostname.includes('.')
      && /^[a-z0-9]+(?:[a-z0-9.-]*[a-z0-9])?$/.test(url.hostname)) publicOrigin = url.origin;
  } catch (_) { /* Formal mini-program access requires an HTTPS domain. */ }
  const imageLimit = Number(env.LIGHTPIC_IMAGE_DAILY_LIMIT || 200);
  const textLimit = Number(env.LIGHTPIC_TEXT_DAILY_LIMIT || 500);
  const callbackConfigured = /^wx[a-zA-Z0-9]{16}$/.test(appid) && /^[a-zA-Z0-9]{3,32}$/.test(token) && /^[a-zA-Z0-9+/]{43}$/.test(aesKey);
  const missing = [];
  if (!callbackConfigured) missing.push('CALLBACK_CONFIG');
  if (!/^[a-zA-Z0-9_-]{16,128}$/.test(appSecret)) missing.push('APP_SECRET');
  if (!publicOrigin) missing.push('HTTPS_PUBLIC_ORIGIN');
  if (!/^[a-f0-9]{64}$/.test(mediaKey)) missing.push('MEDIA_SIGNING_KEY');
  if (![imageLimit, textLimit].every((value) => Number.isSafeInteger(value) && value > 0 && value <= 100000)) missing.push('DAILY_LIMITS');
  if (env.LIGHTPIC_SAFETY_READY !== 'true') missing.push('SAFETY_READY');
  return { appid, appSecret, token, aesKey, mediaKey, publicOrigin, callbackConfigured,
    ready: missing.length === 0, missing, environment: 'self-hosted',
    trustProxy: env.LIGHTPIC_TRUST_PROXY === 'true', dataDir: path.resolve(env.LIGHTPIC_DATA_DIR || '/data'),
    imageLimit, textLimit };
}

module.exports = { readConfig };
