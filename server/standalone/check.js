const crypto = require('node:crypto');
const { readConfig } = require('./config');
const { createWechat } = require('./wechat');
const { signature } = require('../../cloudfunctions/imgSecCheck/wechat-callback');

async function check(target = 'http://127.0.0.1:8080') {
  const config = readConfig();
  if (!config.callbackConfigured) throw new Error('CALLBACK_NOT_CONFIGURED');
  const health = await fetch(target + '/healthz', { signal: AbortSignal.timeout(6000), redirect: 'error' });
  if (!health.ok || (await health.json()).mode !== 'standalone') throw new Error('WRONG_SERVER_MODE');
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = crypto.randomBytes(16).toString('hex');
  const echostr = 'lightpic-standalone-check';
  const query = new URLSearchParams({ timestamp, nonce, echostr, signature: signature(config.token, timestamp, nonce) });
  const challenge = await fetch(`${target}/content-safety/callback?${query}`, { signal: AbortSignal.timeout(6000), redirect: 'error' });
  if (challenge.status !== 200 || await challenge.text() !== echostr) throw new Error('CALLBACK_CHALLENGE_FAILED');
  const bytes = Buffer.from(JSON.stringify({ action: 'LightPicStandaloneCheck' }));
  const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
  const plain = Buffer.concat([crypto.randomBytes(16), length, bytes, Buffer.from(config.appid)]);
  const padding = 32 - plain.length % 32;
  const key = Buffer.from(config.aesKey + '=', 'base64');
  const cipher = crypto.createCipheriv('aes-256-cbc', key, key.subarray(0, 16)); cipher.setAutoPadding(false);
  const Encrypt = Buffer.concat([cipher.update(Buffer.concat([plain, Buffer.alloc(padding, padding)])), cipher.final()]).toString('base64');
  const aesQuery = new URLSearchParams({ timestamp, nonce, encrypt_type: 'aes', msg_signature: signature(config.token, timestamp, nonce, Encrypt) });
  const callback = await fetch(`${target}/content-safety/callback?${aesQuery}`, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
    headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ Encrypt }) });
  if (callback.status !== 200 || await callback.text() !== 'success') throw new Error('CALLBACK_AES_FAILED');
  await createWechat({ config }).getAccessToken();
  return { mode: 'standalone', callbackSignatureVerified: true, callbackAesVerified: true,
    wechatCredentialValid: true, ready: config.ready, missing: config.missing };
}

if (require.main === module) check(process.argv[2]).then((result) => console.log(JSON.stringify(result))).catch((error) => {
  const allowed = ['CALLBACK_NOT_CONFIGURED', 'WRONG_SERVER_MODE', 'CALLBACK_CHALLENGE_FAILED', 'CALLBACK_AES_FAILED'];
  console.error(JSON.stringify({ verified: false, code: allowed.includes(error.message) ? error.message : 'SERVICE_ERROR',
    ...(Number.isInteger(error.providerCode) ? { providerCode: error.providerCode } : {}) }));
  process.exitCode = 1;
});

module.exports = { check };
