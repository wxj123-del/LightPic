const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function bootstrap({ filename, secretFile }) {
  const values = {};
  if (fs.existsSync(filename)) {
    for (const line of fs.readFileSync(filename, 'utf8').split('\n')) {
      const match = /^([A-Z_]+)=(.*)$/.exec(line);
      if (match) values[match[1]] = match[2];
    }
  }
  const supplied = secretFile && fs.existsSync(secretFile) ? fs.readFileSync(secretFile, 'utf8').trim() : '';
  if (supplied && !/^[a-zA-Z0-9_-]{16,128}$/.test(supplied)) throw new Error('INVALID_APP_SECRET');
  Object.assign(values, {
    LIGHTPIC_APPID: 'wx92141185bc34c7b2',
    LIGHTPIC_APP_SECRET: supplied || values.LIGHTPIC_APP_SECRET || '',
    LIGHTPIC_PUBLIC_ORIGIN: values.LIGHTPIC_PUBLIC_ORIGIN || '',
    LIGHTPIC_CALLBACK_TOKEN: values.LIGHTPIC_CALLBACK_TOKEN || crypto.randomBytes(12).toString('hex'),
    LIGHTPIC_CALLBACK_AES_KEY: values.LIGHTPIC_CALLBACK_AES_KEY || crypto.randomBytes(32).toString('base64').slice(0, 43),
    LIGHTPIC_MEDIA_SIGNING_KEY: values.LIGHTPIC_MEDIA_SIGNING_KEY || crypto.randomBytes(32).toString('hex'),
    LIGHTPIC_SAFETY_READY: values.LIGHTPIC_SAFETY_READY || 'false',
    LIGHTPIC_TRUST_PROXY: 'true', LIGHTPIC_DATA_DIR: '/data',
    LIGHTPIC_IMAGE_DAILY_LIMIT: values.LIGHTPIC_IMAGE_DAILY_LIMIT || '200',
    LIGHTPIC_TEXT_DAILY_LIMIT: values.LIGHTPIC_TEXT_DAILY_LIMIT || '500',
  });
  if (Object.values(values).some((value) => /[\r\n]/.test(value))) throw new Error('INVALID_CONFIG');
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const temporary = filename + '.' + crypto.randomBytes(8).toString('hex');
  try {
    fs.writeFileSync(temporary, Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(''), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, filename);
    fs.chmodSync(filename, 0o600);
  } finally { fs.rmSync(temporary, { force: true }); }
  return { appSecretConfigured: !!values.LIGHTPIC_APP_SECRET, callbackKeysConfigured: true };
}

if (require.main === module) {
  try { console.log(JSON.stringify(bootstrap({ filename: process.argv[2], secretFile: process.argv[3] }))); }
  catch (_) { console.error('Private configuration could not be prepared.'); process.exitCode = 1; }
}

module.exports = { bootstrap };
