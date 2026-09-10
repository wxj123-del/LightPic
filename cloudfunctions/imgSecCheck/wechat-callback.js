const crypto = require('node:crypto');

function equalHex(actual, expected) {
  return typeof actual === 'string' && /^[a-f0-9]{40}$/i.test(actual)
    && crypto.timingSafeEqual(Buffer.from(actual, 'hex'), Buffer.from(expected, 'hex'));
}

function signature(token, timestamp, nonce, encrypted) {
  const fields = encrypted === undefined ? [token, timestamp, nonce] : [token, timestamp, nonce, encrypted];
  return crypto.createHash('sha1').update(fields.sort().join('')).digest('hex');
}

function decryptMessage(encrypted, key, appid) {
  if (typeof encrypted !== 'string' || encrypted.length > 350000 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encrypted)) throw new Error('INVALID_CIPHER');
  const ciphertext = Buffer.from(encrypted, 'base64');
  if (!ciphertext.length || ciphertext.length % 16) throw new Error('INVALID_CIPHER');
  const aesKey = Buffer.from(key + '=', 'base64');
  const decipher = crypto.createDecipheriv('aes-256-cbc', aesKey, aesKey.subarray(0, 16));
  decipher.setAutoPadding(false);
  const padded = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  const padding = padded[padded.length - 1];
  if (padding < 1 || padding > 32 || padded.subarray(padded.length - padding).some((byte) => byte !== padding)) throw new Error('INVALID_PADDING');
  const plain = padded.subarray(0, padded.length - padding);
  if (plain.length < 20) throw new Error('INVALID_MESSAGE');
  const length = plain.readUInt32BE(16);
  if (length > plain.length - 20 || plain.subarray(20 + length).toString('utf8') !== appid) throw new Error('APPID_MISMATCH');
  return JSON.parse(plain.subarray(20, 20 + length).toString('utf8'));
}

async function handleHttp(event, config, receiveCallback, now = Date.now) {
  const response = (statusCode, body) => ({ statusCode, headers: { 'Content-Type': 'text/plain; charset=utf-8' }, body });
  if (!config.callbackConfigured) return response(503, 'not configured');
  const query = event.queryStringParameters || {};
  if (typeof query.timestamp !== 'string' || !/^\d{10,13}$/.test(query.timestamp)
    || Math.abs(now() / 1000 - Number(query.timestamp)) > 600
    || typeof query.nonce !== 'string' || !query.nonce.length || query.nonce.length > 128) return response(403, 'forbidden');
  if (event.httpMethod === 'GET') {
    if (!equalHex(query.signature, signature(config.token, query.timestamp, query.nonce))) return response(403, 'forbidden');
    return typeof query.echostr === 'string' && query.echostr.length <= 1024 ? response(200, query.echostr) : response(400, 'invalid challenge');
  }
  if (event.httpMethod !== 'POST') return response(405, 'method not allowed');
  let payload;
  try {
    if (typeof event.body !== 'string' || Buffer.byteLength(event.body) > 500000) return response(413, 'too large');
    const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
    const envelope = JSON.parse(raw);
    if (query.encrypt_type !== 'aes' || typeof envelope.Encrypt !== 'string'
      || !equalHex(query.msg_signature, signature(config.token, query.timestamp, query.nonce, envelope.Encrypt))) return response(403, 'forbidden');
    payload = decryptMessage(envelope.Encrypt, config.aesKey, config.appid);
  } catch (_) { return response(403, 'forbidden'); }
  try {
    await receiveCallback(payload);
    return response(200, 'success');
  } catch (_) {
    // A transient database failure must be retried by WeChat, never acknowledged as accepted.
    return response(503, 'retry');
  }
}

module.exports = { handleHttp, signature, decryptMessage };
