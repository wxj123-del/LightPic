const crypto = require('node:crypto');
const path = require('node:path');
const { createService, createCloudStore } = require('../../cloudfunctions/imgSecCheck/service');
const { createDatabase } = require('./sqlite');
const { createFiles } = require('./files');
const { createWechat } = require('./wechat');

const SESSIONS = 'lightpic_safety_sessions';
const SESSION_SECONDS = 90 * 60;

function createRuntime({ config, now = Date.now, database = createDatabase(path.join(config.dataDir, 'safety.sqlite')), wechat, log = () => {} }) {
  const store = createCloudStore(database, { dailyImageLimit: config.imageLimit, dailyTextLimit: config.textLimit, globalCallLimit: null });
  const files = createFiles({ config, store, now });
  const api = wechat || createWechat({ config, now, log });
  const cloud = { deleteFile: files.deleteFile, getTempFileURL: files.getTempFileURL,
    openapi: { security: { mediaCheckAsync: (input) => api.mediaCheckAsync(input), msgSecCheck: (input) => api.msgSecCheck(input) } } };
  const service = createService({ cloud, store, config, now, inspect: files.inspect, validateFile: files.validateFile });
  const context = (owner) => ({ OPENID: owner, APPID: config.appid, ENV: config.environment });
  let cleaning;
  return {
    config, store, files, service, wechat: api,
    async login(code) {
      const { openid } = await api.codeToSession(code);
      if (typeof openid !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(openid)) throw Object.assign(new Error('LOGIN_FAILED'), { code: 'UNAUTHORIZED' });
      const token = crypto.randomBytes(32).toString('hex');
      const id = crypto.createHash('sha256').update(token).digest('hex');
      await database.collection(SESSIONS).doc(id).set({ data: { owner: openid, expiresAt: now() + SESSION_SECONDS * 1000 } });
      return { token, expiresIn: SESSION_SECONDS };
    },
    async authenticate(header) {
      const match = /^Bearer ([a-f0-9]{64})$/.exec(header || '');
      if (!match) return null;
      const id = crypto.createHash('sha256').update(match[1]).digest('hex');
      const session = await store.get(SESSIONS, id);
      return session && session.expiresAt > now() && typeof session.owner === 'string'
        && /^[a-zA-Z0-9_-]{1,128}$/.test(session.owner) ? session.owner : null;
    },
    async client(event, owner) {
      await store.recordInvocation();
      return service.client(event, context(owner));
    },
    async cleanup() {
      if (cleaning) return cleaning;
      cleaning = (async () => {
        await service.cleanup({ SOURCE: 'wx_trigger', ENV: config.environment });
        await files.cleanupOrphans();
        const expired = await database.collection(SESSIONS).where({ expiresAt: database.command.lte(now()) }).limit(100).get();
        for (const session of expired.data) await database.collection(SESSIONS).doc(session._id).remove();
      })().finally(() => { cleaning = null; });
      return cleaning;
    },
    async close() { try { if (cleaning) await cleaning; } finally { await database.close(); } },
  };
}

module.exports = { createRuntime, SESSIONS, SESSION_SECONDS };
