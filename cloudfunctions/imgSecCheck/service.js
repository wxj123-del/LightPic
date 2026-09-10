const crypto = require('node:crypto');
const https = require('node:https');

const TASKS = 'lightpic_safety_tasks';
const CALLBACKS = 'lightpic_safety_callbacks';
const TTL = 30 * 60 * 1000;
const MAX_BYTES = 8 * 1024 * 1024;
const TERMINAL = new Set(['pass', 'reject', 'review', 'error']);
const MESSAGES = {
  NOT_CONFIGURED: '图片检测服务尚未配置完成，请稍后重试',
  UNAUTHORIZED: '请从小程序内发起检测', INVALID_INPUT: '检测参数无效，请重新选择图片',
  NOT_FOUND: '检测任务不存在或已过期，请重新检测', INVALID_FILE: '检测图片不属于当前任务，请重新检测',
  TOO_LARGE: '检测图片超过 8 MB，请压缩后重试', INVALID_IMAGE: '检测图片格式无效，请重新选择图片',
  TIMEOUT: '检测超时，请重新检测', CANCELLED: '检测已取消',
  SERVICE_ERROR: '检测服务暂时不可用，请稍后重试', DOWNLOAD_FAILED: '检测图片读取失败，请重新检测',
  RISKY: '图片或文字未通过内容检测，请更换内容', REVIEW: '内容需进一步审核，请更换内容后重试',
};

function failure(code) { return Object.assign(new Error(MESSAGES[code] || MESSAGES.SERVICE_ERROR), { code }); }
function outcome(code) { return { status: 'error', code, message: MESSAGES[code] || MESSAGES.SERVICE_ERROR }; }
function readConfig(env = {}) {
  const appid = env.LIGHTPIC_APPID || '';
  const environment = env.LIGHTPIC_ENV_ID || '';
  const token = env.LIGHTPIC_CALLBACK_TOKEN || '';
  const aesKey = env.LIGHTPIC_CALLBACK_AES_KEY || '';
  const callbackConfigured = /^wx[a-zA-Z0-9]{16}$/.test(appid) && /^[a-zA-Z0-9_-]{1,128}$/.test(environment)
    && /^[a-zA-Z0-9]{3,32}$/.test(token) && /^[a-zA-Z0-9+/]{43}$/.test(aesKey);
  return { appid, environment, token, aesKey, callbackConfigured, ready: callbackConfigured && env.LIGHTPIC_SAFETY_READY === 'true' };
}

function publicTask(task) {
  if (!task) throw failure('NOT_FOUND');
  const result = { status: task.status, taskId: task._id };
  if (task.status === 'ready') result.cloudPath = task.cloudPath;
  if (task.code) { result.code = task.code; result.message = MESSAGES[task.code] || MESSAGES.SERVICE_ERROR; }
  return result;
}

function checkFile(fileID, task, environment) {
  const prefix = `cloud://${environment}.`;
  if (typeof fileID !== 'string' || fileID.length > 1024 || !fileID.startsWith(prefix)) throw failure('INVALID_FILE');
  const tail = fileID.slice(prefix.length);
  const slash = tail.indexOf('/');
  if (slash < 1 || !/^[a-zA-Z0-9_-]+$/.test(tail.slice(0, slash)) || tail.slice(slash + 1) !== task.cloudPath) throw failure('INVALID_FILE');
}

function resultStatus(result) {
  const code = result && (result.errcode === undefined ? result.errCode : result.errcode);
  if (code !== 0) return { status: 'error', code: code === -1008 ? 'DOWNLOAD_FAILED' : 'SERVICE_ERROR' };
  const suggest = result.result && result.result.suggest;
  if (suggest === 'pass') return { status: 'pass' };
  if (suggest === 'risky') return { status: 'reject', code: 'RISKY' };
  if (suggest === 'review') return { status: 'review', code: 'REVIEW' };
  return { status: 'error', code: 'SERVICE_ERROR' };
}

function inspectMedia(url) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (_) { reject(failure('DOWNLOAD_FAILED')); return; }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) { reject(failure('DOWNLOAD_FAILED')); return; }
    let size = 0;
    let prefix = Buffer.alloc(0);
    let finished = false;
    let request;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(size);
    };
    const timer = setTimeout(() => { if (request) request.destroy(); finish(failure('DOWNLOAD_FAILED')); }, 12000);
    request = https.get(parsed, { timeout: 12000 }, (response) => {
      if (response.statusCode !== 200) { response.destroy(); finish(failure('DOWNLOAD_FAILED')); return; }
      if (Number(response.headers['content-length']) > MAX_BYTES) { response.destroy(); finish(failure('TOO_LARGE')); return; }
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) { response.destroy(); finish(failure('TOO_LARGE')); return; }
        if (prefix.length < 3) prefix = Buffer.concat([prefix, chunk.subarray(0, 3 - prefix.length)]);
      });
      response.on('end', () => {
        if (!size || prefix.length < 3 || prefix[0] !== 255 || prefix[1] !== 216 || prefix[2] !== 255) finish(failure('INVALID_IMAGE'));
        else finish();
      });
      response.on('aborted', () => finish(failure('DOWNLOAD_FAILED')));
      response.on('error', () => finish(failure('DOWNLOAD_FAILED')));
    });
    request.on('timeout', () => { request.destroy(); finish(failure('DOWNLOAD_FAILED')); });
    request.on('error', () => finish(failure('DOWNLOAD_FAILED')));
  });
}

function createService({ cloud, store, config, now = Date.now, randomId = () => crypto.randomBytes(16).toString('hex'), inspect = inspectMedia }) {
  function authorize(context) {
    if (!config.ready) throw failure('NOT_CONFIGURED');
    if (!context || !/^[a-zA-Z0-9_-]{1,128}$/.test(context.OPENID || '') || context.APPID !== config.appid
      || context.ENV !== config.environment) throw failure('UNAUTHORIZED');
    return context.OPENID;
  }

  async function cleanFile(task) {
    if (!task || !task.fileID || task.cleaned || !TERMINAL.has(task.status)) return task;
    try {
      const result = await cloud.deleteFile({ fileList: [task.fileID] });
      const file = result && result.fileList && result.fileList[0];
      if (!file || file.status !== 0) return task;
      return await store.mutate(TASKS, task._id, (current) => current && current.fileID === task.fileID ? Object.assign({}, current, { cleaned: true }) : current);
    } catch (_) { return task; }
  }

  async function owned(taskId, owner) {
    if (typeof taskId !== 'string' || !/^[a-f0-9]{32}$/.test(taskId)) throw failure('INVALID_INPUT');
    let task = await store.get(TASKS, taskId);
    if (!task || task.owner !== owner) throw failure('NOT_FOUND');
    if (task.expiresAt <= now() && task.code !== 'TIMEOUT') {
      task = await store.mutate(TASKS, taskId, (current) => current && Object.assign({}, current, { status: 'error', code: 'TIMEOUT' }));
    }
    if (!task) throw failure('NOT_FOUND');
    return task;
  }

  async function reconcile(task) {
    if (!task || task.status !== 'pending' || !task.traceId) return task;
    const receipt = await store.get(CALLBACKS, crypto.createHash('sha256').update(task.traceId).digest('hex'));
    if (!receipt || receipt.traceId !== task.traceId || receipt.expiresAt <= now()) return task;
    const result = resultStatus(receipt.result);
    return store.mutate(TASKS, task._id, (current) => {
      if (!current || current.status !== 'pending' || current.traceId !== task.traceId) return current;
      if (current.expiresAt <= now()) return Object.assign({}, current, { status: 'error', code: 'TIMEOUT' });
      return Object.assign({}, current, result);
    });
  }

  async function submit(event, owner) {
    let task = await owned(event.taskId, owner);
    checkFile(event.fileID, task, config.environment);
    if (task.fileID && task.fileID !== event.fileID) throw failure('INVALID_FILE');
    if (task.status !== 'ready') {
      if (!task.fileID) task = await store.mutate(TASKS, task._id, (current) => current && Object.assign({}, current, { fileID: event.fileID, cleaned: false }));
      return publicTask(await cleanFile(await reconcile(task)));
    }
    const attemptId = randomId();
    task = await store.mutate(TASKS, task._id, (current) => {
      if (!current || current.owner !== owner || current.status !== 'ready') return current;
      if (current.expiresAt <= now()) return Object.assign({}, current, { status: 'error', code: 'TIMEOUT', fileID: event.fileID });
      return Object.assign({}, current, { status: 'pending', fileID: event.fileID, attemptId });
    });
    if (!task || task.attemptId !== attemptId) return publicTask(await cleanFile(await reconcile(task)));
    try {
      const urls = await cloud.getTempFileURL({ fileList: [{ fileID: task.fileID, maxAge: 3600 }] });
      const file = urls && urls.fileList && urls.fileList[0];
      if (!file || file.fileID !== task.fileID || file.status !== 0 || typeof file.tempFileURL !== 'string') throw failure('DOWNLOAD_FAILED');
      await inspect(file.tempFileURL);
      const latest = await store.get(TASKS, task._id);
      if (!latest || latest.status !== 'pending' || latest.expiresAt <= now()) return publicTask(await cleanFile(await owned(task._id, owner)));
      const result = await cloud.openapi.security.mediaCheckAsync({ mediaUrl: file.tempFileURL, mediaType: 2, version: 2, scene: 4, openid: owner });
      if (!result || result.errCode !== 0 || typeof result.traceId !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(result.traceId)) throw failure('SERVICE_ERROR');
      task = await store.mutate(TASKS, task._id, (current) => current && Object.assign({}, current, { traceId: result.traceId }));
      task = await reconcile(task);
    } catch (error) {
      const code = Object.prototype.hasOwnProperty.call(MESSAGES, error.code) ? error.code : 'SERVICE_ERROR';
      task = await store.mutate(TASKS, task._id, (current) => current && current.status === 'pending' ? Object.assign({}, current, { status: 'error', code }) : current);
    }
    return publicTask(await cleanFile(task));
  }

  async function client(event, context) {
    try {
      const owner = authorize(context);
      if (!event || typeof event !== 'object' || Array.isArray(event) || event.httpMethod || event.Type) throw failure('INVALID_INPUT');
      if (event.action === 'prepare') {
        const taskId = randomId();
        const task = { _id: taskId, owner, cloudPath: `moderation/${owner}/${taskId}.jpg`, status: 'ready', createdAt: now(), expiresAt: now() + TTL, cleaned: false };
        await store.mutate(TASKS, taskId, (existing) => { if (existing) throw failure('SERVICE_ERROR'); return task; });
        return publicTask(task);
      }
      if (event.action === 'submit') return await submit(event, owner);
      if (event.action === 'status') return publicTask(await cleanFile(await reconcile(await owned(event.taskId, owner))));
      if (event.action === 'abandon') {
        let task = await owned(event.taskId, owner);
        if (event.fileID !== undefined) checkFile(event.fileID, task, config.environment);
        task = await store.mutate(TASKS, task._id, (current) => current && Object.assign({}, current, {
          status: 'error', code: 'CANCELLED', fileID: current.fileID || event.fileID || '',
        }));
        return publicTask(await cleanFile(task));
      }
      if (event.action === 'text') {
        if (typeof event.text !== 'string' || !event.text.trim() || Array.from(event.text).length > 100) throw failure('INVALID_INPUT');
        const response = await cloud.openapi.security.msgSecCheck({ content: event.text, version: 2, scene: 4, openid: owner });
        const result = resultStatus(response);
        return result.code ? Object.assign(result, { message: MESSAGES[result.code] }) : result;
      }
      throw failure('INVALID_INPUT');
    } catch (error) { return outcome(Object.prototype.hasOwnProperty.call(MESSAGES, error.code) ? error.code : 'SERVICE_ERROR'); }
  }

  async function receiveCallback(payload) {
    if (!payload || payload.Event !== 'wxa_media_check' || payload.MsgType !== 'event') return;
    if (payload.appid !== config.appid || payload.version !== 2 || typeof payload.trace_id !== 'string' || !/^[a-zA-Z0-9_-]{1,160}$/.test(payload.trace_id)) return;
    const id = crypto.createHash('sha256').update(payload.trace_id).digest('hex');
    // Inbox-first persistence closes the race where WeChat pushes before submit stores trace_id.
    await store.mutate(CALLBACKS, id, (existing) => existing || {
      _id: id, traceId: payload.trace_id, result: { errcode: typeof payload.errcode === 'number' ? payload.errcode : -1, result: { suggest: payload.result && payload.result.suggest || '' } }, expiresAt: now() + TTL,
    });
    const task = await store.findTaskByTrace(payload.trace_id);
    if (task) await cleanFile(await reconcile(task));
  }

  async function cleanup(context) {
    if (!config.callbackConfigured || !context || context.SOURCE !== 'wx_trigger' || context.ENV !== config.environment) return outcome('UNAUTHORIZED');
    let removed = 0;
    const tasks = await store.cleanupTasks(now());
    for (let task of tasks) {
      if (task.expiresAt <= now() && !TERMINAL.has(task.status)) task = await store.mutate(TASKS, task._id, (current) => current && Object.assign({}, current, { status: 'error', code: 'TIMEOUT' }));
      task = await cleanFile(task);
      if (!task) continue;
      if (task.expiresAt <= now() && (!task.fileID || task.cleaned)) { await store.remove(TASKS, task._id); removed += 1; }
    }
    await store.removeExpiredCallbacks(now());
    return { status: 'complete', removed };
  }

  return { client, receiveCallback, cleanup };
}

function createCloudStore(db) {
  async function getFrom(database, name, id) {
    try { const result = await database.collection(name).doc(id).get(); return result.data || null; }
    catch (error) {
      if (error && /document[^\n]*(does not exist|not exist|not found)/i.test(error.errMsg || error.message || '')) return null;
      throw error;
    }
  }
  return {
    get: (name, id) => getFrom(db, name, id),
    mutate: (name, id, change) => db.runTransaction(async (transaction) => {
      const current = await getFrom(transaction, name, id);
      const next = change(current);
      if (next && next !== current) {
        const data = Object.assign({}, next); delete data._id;
        await transaction.collection(name).doc(id).set({ data });
      }
      return next;
    }),
    async findTaskByTrace(traceId) { const result = await db.collection(TASKS).where({ traceId }).limit(1).get(); return result.data[0] || null; },
    async cleanupTasks(timestamp) {
      const expired = await db.collection(TASKS).where({ expiresAt: db.command.lte(timestamp) }).limit(100).get();
      const dirty = await db.collection(TASKS).where({ status: db.command.in(Array.from(TERMINAL)), cleaned: false }).limit(100).get();
      return Array.from(new Map(expired.data.concat(dirty.data).map((entry) => [entry._id, entry])).values());
    },
    remove: (name, id) => db.collection(name).doc(id).remove(),
    async removeExpiredCallbacks(timestamp) {
      const result = await db.collection(CALLBACKS).where({ expiresAt: db.command.lte(timestamp) }).limit(100).get();
      for (const entry of result.data) await db.collection(CALLBACKS).doc(entry._id).remove();
    },
  };
}

module.exports = { createService, createCloudStore, readConfig, inspectMedia, resultStatus, TASKS, CALLBACKS, TTL, MAX_BYTES };
