const config = require('../config/content-safety');
const engine = require('./image-engine');
const serverMode = config.backend === 'server';
const serverApi = serverMode ? require('./safety-api').createTransport({ platform: typeof wx === 'undefined' ? null : wx, config }) : null;

const APPROVAL_TTL = 25 * 60 * 1000;
const TASK_TTL = 29 * 60 * 1000;
const POLL_TIMEOUT = 45000;
const POLL_INTERVAL = 1500;
const FAST_POLL_INTERVAL = 800;
const FAST_POLL_WINDOW = 8000;
const SERVER_IMAGE_CONCURRENCY = 5;
const SERVER_UPLOAD_CONCURRENCY = 2;
const BATCH_SUBMIT_COOLDOWN = 1000;
const BATCH_POLL_INTERVAL = 2000;
const RATE_WAIT_TIMEOUT = 15000;
const RATE_MAX_RETRIES = 6;
const CONTENT_REJECTED_MESSAGE = '内容含违规信息';
const approved = new Map();
const tasks = new Map();
let initialized = false;
let consented = false;
let consentRequest = null;

function failure(code, message) { return Object.assign(new Error(message), { code }); }
function cancelled(signal) {
  if (signal && signal.aborted) throw failure('CANCELLED', '已取消内容检测');
}
function key(image) { return JSON.stringify([image.path, image.width, image.height, image.size]); }
function expired() { return !serverMode && Number.isFinite(config.cloudExpiresAt) && config.cloudExpiresAt > 0 && Date.now() >= config.cloudExpiresAt; }
function initialize() {
  if (serverMode) return serverApi.initialize();
  if (expired()) return false;
  if (initialized) return true;
  if (!config.env || typeof wx === 'undefined' || !wx.cloud) return false;
  try {
    wx.cloud.init({ env: config.env, traceUser: false });
    initialized = true;
    return true;
  } catch (_) { return false; }
}
function requireCloud() {
  if (expired()) throw failure('CLOUD_EXPIRED', '内容检测服务已到期');
  if (!initialize()) throw failure('UNAVAILABLE', '内容检测服务尚未配置，请联系开发者');
}

// Native requests may finish after a timeout; discard their result and clean late uploads.
function request(api, args, { signal, timeout = 20000, late } = {}) {
  cancelled(signal);
  return new Promise((resolve, reject) => {
    let done = false;
    let nativeTask;
    let watcher;
    const finish = (error, value) => {
      if (done) { if (!error && late) late(value); return; }
      done = true;
      clearTimeout(timer);
      clearInterval(watcher);
      if (error) reject(error); else resolve(value);
    };
    const abort = (error) => {
      finish(error);
      if (nativeTask && typeof nativeTask.abort === 'function') nativeTask.abort();
    };
    const timer = setTimeout(() => abort(failure('TIMEOUT', '内容检测请求超时，请重新检测')), timeout);
    if (signal) watcher = setInterval(() => {
      if (signal.aborted) abort(failure('CANCELLED', '已取消内容检测'));
    }, 100);
    try {
      nativeTask = api(Object.assign({}, args, {
        success: (value) => {
          if (signal && signal.aborted) { abort(failure('CANCELLED', '已取消内容检测')); if (late) late(value); }
          else finish(null, value);
        },
        fail: () => finish(failure('UNAVAILABLE', '内容检测服务暂不可用，请重新检测')),
      }));
    } catch (_) { finish(failure('UNAVAILABLE', '内容检测服务暂不可用，请重新检测')); }
  });
}
async function call(action, data = {}, options = {}) {
  // Cleanup remains allowed for tasks uploaded before the cutoff.
  if (action !== 'abandon') requireCloud();
  if (serverMode) return serverApi.call(action, data, { ...options, request });
  const response = await request(wx.cloud.callFunction.bind(wx.cloud), {
    name: config.functionName, data: Object.assign({}, data, { action }),
  }, options);
  if (!response || !response.result || typeof response.result.status !== 'string') {
    throw failure('UNAVAILABLE', '内容检测返回异常，请重新检测');
  }
  return response.result;
}
async function callModeration(action, data, options = {}) {
  const deadline = Date.now() + RATE_WAIT_TIMEOUT;
  for (let retry = 0; ; retry += 1) {
    const result = await call(action, data, options);
    if (result.status !== 'error' || result.code !== 'RATE_LIMITED') return result;
    const delay = Number.isFinite(result.retryAfterMs) ? Math.max(1000, Math.min(5000, result.retryAfterMs)) : 1000;
    if (retry >= RATE_MAX_RETRIES || Date.now() + delay >= deadline) throw failure('BUSY', '检测服务繁忙，请稍后重试');
    if (options.onWaiting) options.onWaiting();
    await waitForPoll(options.signal, delay);
    if (Date.now() >= deadline) throw failure('BUSY', '检测服务繁忙，请稍后重试');
  }
}
async function consent(signal) {
  cancelled(signal);
  if (consented) return;
  if (!consentRequest) {
    consentRequest = request(wx.showModal.bind(wx), {
      title: '内容安全检测',
      content: '为防止违规内容传播，所选图片、生成的图片成品、动图与视频成品的画面帧及水印、二维码文字将发送至微信内容安全服务检测。图片会临时存储在云端，检测结束或任务过期后清理。编辑与视频转换仍在本机完成，不上传原始视频。是否同意？',
      confirmText: '同意检测', cancelText: '取消',
    }, { signal, timeout: 120000 }).then((answer) => {
      if (!answer.confirm) throw failure('CANCELLED', '已取消内容检测');
      consented = true;
    }).finally(() => { consentRequest = null; });
  }
  await consentRequest;
  cancelled(signal);
}
function remember(image) {
  approved.set(key(image), Date.now() + APPROVAL_TTL);
  while (approved.size > 180) approved.delete(approved.keys().next().value);
}
function isApproved(image) {
  if (!image || typeof image.path !== 'string') return false;
  const id = key(image);
  if ((approved.get(id) || 0) > Date.now()) return true;
  approved.delete(id);
  return false;
}
function assertApproved(images) {
  if (!Array.isArray(images) || !images.length || !images.every(isApproved)) {
    throw failure('UNVERIFIED', '图片检测未完成或已过期，请重新检测后再保存或分享');
  }
}
function verdict(result) {
  if (result.status === 'pass') return true;
  if (result.status === 'reject') throw failure('REJECTED', CONTENT_REJECTED_MESSAGE);
  if (result.status === 'review') throw failure('REVIEW', CONTENT_REJECTED_MESSAGE);
  if (result.status === 'error') {
    if (['USER_IMAGE_QUOTA', 'USER_TEXT_QUOTA', 'GLOBAL_QUOTA'].includes(result.code)) {
      throw failure('QUOTA_EXCEEDED', result.message || '检测额度已用完，请稍后再试');
    }
    throw Object.assign(failure('UNAVAILABLE', result.code === 'NOT_CONFIGURED'
      ? '内容检测服务尚未配置完成，请联系开发者' : '内容检测失败，请重新检测；持续失败请联系开发者'), { terminal: true });
  }
  if (!['ready', 'pending'].includes(result.status)) throw failure('UNAVAILABLE', '内容检测返回异常，请重新检测');
  return false;
}
function removeLocal(path) {
  try { wx.getFileSystemManager().unlink({ filePath: path, fail() {} }); } catch (_) { /* Platform temp-file cleanup remains available. */ }
}
async function abandon(task) {
  try { await call('abandon', { taskId: task.taskId, fileID: task.fileID }, { timeout: 5000 }); } catch (_) { /* Server expiration cleanup handles disconnected clients. */ }
}
function removeRemote(fileID) {
  if (serverMode) {
    serverApi.remove(fileID, { request, timeout: 5000 }).catch(() => {});
    return;
  }
  if (fileID) {
    try { wx.cloud.deleteFile({ fileList: [fileID], fail() {} }); } catch (_) { /* Server cleanup also owns this upload. */ }
  }
}
async function sample(image, signal) {
  if (typeof wx.createOffscreenCanvas !== 'function') throw failure('UNAVAILABLE', '当前微信版本不支持图片检测，请升级微信');
  const canvas = wx.createOffscreenCanvas({ type: '2d', width: 1, height: 1 });
  let results;
  try {
    results = await engine.processImages(canvas, [image], { tool: 'compress', format: 'jpg', quality: 90, targetKB: 8000, background: '#ffffff', signal });
    if (!results[0] || results[0].size <= 0 || results[0].size > 8 * 1024 * 1024) throw failure('TOO_LARGE', '图片过大，无法进行内容检测，请先缩小图片');
    cancelled(signal);
    return results[0].path;
  } catch (error) {
    for (const result of results || error.partialResults || []) removeLocal(result.path);
    throw error;
  } finally { canvas.width = 1; canvas.height = 1; }
}
async function waitForPoll(signal, delay) {
  const until = Date.now() + delay;
  while (Date.now() < until) {
    cancelled(signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
function createPermitPool(capacity) {
  const waiting = [];
  let available = capacity;
  return async function acquire() {
    if (available > 0) available--;
    else await new Promise((resolve) => waiting.push(resolve));
    return () => {
      const next = waiting.shift();
      if (next) next();
      else available++;
    };
  };
}
function createBatchStages(fastPolling) {
  const acquireSubmission = createPermitPool(1);
  let nextSubmissionAt = 0;
  return {
    acquireUpload: createPermitPool(SERVER_UPLOAD_CONCURRENCY),
    fastPolling,
    async submit(data, options) {
      const release = await acquireSubmission();
      try {
        const delay = nextSubmissionAt - Date.now();
        if (delay > 0) await waitForPoll(options.signal, delay);
        cancelled(options.signal);
        return await callModeration('submit', data, options);
      } finally {
        // Pace submissions after the previous response to match the server's cooldown.
        nextSubmissionAt = Date.now() + BATCH_SUBMIT_COOLDOWN;
        release();
      }
    },
  };
}
async function checkOne(image, { signal, onWaiting, onFailure, stages }) {
  cancelled(signal);
  if (isApproved(image)) return;
  const id = key(image);
  let task = tasks.get(id);
  let samplePath;
  let releaseUpload;
  try {
    if (task && task.expires <= Date.now()) {
      await abandon(task); tasks.delete(id); task = null;
    }
    if (!task) {
      if (stages) releaseUpload = await stages.acquireUpload();
      cancelled(signal);
      samplePath = await sample(image, signal);
      const prepared = await call('prepare', {}, { signal, late: (response) => {
        if (response && response.result && response.result.taskId) abandon(response.result);
      } });
      if (prepared.status === 'error') verdict(prepared);
      if (prepared.status !== 'ready' || typeof prepared.taskId !== 'string' || !prepared.cloudPath || !prepared.cloudPath.startsWith('moderation/')) {
        throw failure('UNAVAILABLE', '内容检测服务准备失败，请重试');
      }
      task = { taskId: prepared.taskId, expires: Date.now() + TASK_TTL };
      tasks.set(id, task);
      requireCloud();
      const uploadOptions = { signal, timeout: 45000, late: (result) => removeRemote(result && result.fileID) };
      const upload = serverMode ? await serverApi.upload(prepared.cloudPath, samplePath, { ...uploadOptions, request })
        : await request(wx.cloud.uploadFile.bind(wx.cloud), { cloudPath: prepared.cloudPath, filePath: samplePath }, uploadOptions);
      if (!upload || !upload.fileID) throw failure('UNAVAILABLE', '图片上传失败，请重新检测');
      task.fileID = upload.fileID;
      removeLocal(samplePath); samplePath = null;
      if (releaseUpload) {
        releaseUpload();
        releaseUpload = null;
      }
    }
    cancelled(signal);
    const data = { taskId: task.taskId, fileID: task.fileID };
    const options = { signal, onWaiting };
    const submit = () => stages ? stages.submit(data, options) : callModeration('submit', data, options);
    let result = await submit();
    const started = Date.now();
    const deadline = started + POLL_TIMEOUT;
    const fastUntil = serverMode && (!stages || stages.fastPolling) ? started + FAST_POLL_WINDOW : started;
    const regularPoll = stages ? BATCH_POLL_INTERVAL : POLL_INTERVAL;
    while (!verdict(result)) {
      cancelled(signal);
      const now = Date.now();
      if (now >= deadline) throw failure('TIMEOUT', '微信审核仍在进行，请稍后点击重新检测');
      if (onWaiting) onWaiting();
      const fastPoll = result.status === 'pending' && now < fastUntil;
      await waitForPoll(signal, fastPoll ? FAST_POLL_INTERVAL : regularPoll);
      result = result.status === 'ready'
        ? await submit()
        : await call('status', { taskId: task.taskId }, { signal, timeout: Math.min(15000, Math.max(100, deadline - Date.now())) });
    }
    cancelled(signal);
    remember(image);
    tasks.delete(id);
  } catch (error) {
    const wasCancelled = signal && signal.aborted;
    if (!wasCancelled && onFailure) onFailure(error);
    if (task && (wasCancelled || error.terminal || ['CANCELLED', 'CLOUD_EXPIRED', 'REJECTED', 'REVIEW'].includes(error.code) || !task.fileID)) {
      tasks.delete(id);
      await abandon(task);
    }
    if (wasCancelled) throw failure('CANCELLED', '已取消内容检测');
    throw error;
  } finally {
    if (samplePath) removeLocal(samplePath);
    if (releaseUpload) releaseUpload();
  }
}
async function checkImages(images, { signal, onProgress } = {}) {
  if (!Array.isArray(images) || !images.length || images.length > 54 || images.some((image) => !image || !image.path || !image.width || !image.height || !image.size)) {
    throw failure('INVALID', '请选择有效的图片进行检测');
  }
  requireCloud();
  await consent(signal);
  for (const [id, task] of tasks) {
    if (task.expires <= Date.now()) { tasks.delete(id); await abandon(task); }
  }
  if (tasks.size > 108) throw failure('UNAVAILABLE', '待检测任务过多，请稍后再试');

  const groups = new Map();
  for (const image of images) {
    const id = key(image);
    const entry = groups.get(id);
    if (entry) entry.count++;
    else groups.set(id, { image, count: 1 });
  }
  const entries = Array.from(groups.values());
  const workerCount = serverMode ? Math.min(SERVER_IMAGE_CONCURRENCY, entries.length) : 1;
  const stages = workerCount > SERVER_UPLOAD_CONCURRENCY
    ? createBatchStages(entries.length <= SERVER_IMAGE_CONCURRENCY) : null;
  let next = 0;
  let completed = 0;
  let lastLabel;
  let stopped = false;
  let firstError;
  const batchSignal = { get aborted() { return stopped || Boolean(signal && signal.aborted); } };
  function stop(error) {
    if (stopped) return;
    firstError = error;
    stopped = true;
  }
  function notify(phase, count) {
    const label = `${phase} ${count}/${images.length}`;
    if (!onProgress || batchSignal.aborted || label === lastLabel) return;
    lastLabel = label;
    onProgress({ completed, total: images.length, label });
  }
  async function worker() {
    try {
      while (next < entries.length && !batchSignal.aborted) {
        const { image, count } = entries[next++];
        notify('检测图片', completed + 1);
        await checkOne(image, {
          signal: workerCount > 1 ? batchSignal : signal,
          stages,
          onWaiting: () => notify('等待微信审核', completed + 1),
          // Stop peers as soon as a failure is known, before waiting for upload cleanup.
          onFailure: stop,
        });
        completed += count;
        notify('检测完成', completed);
      }
    } catch (error) { stop(error); }
  }
  await Promise.all(Array.from({ length: workerCount }, worker));
  cancelled(signal);
  if (stopped) throw firstError;
}
async function checkText(text, { signal } = {}) {
  if (text === undefined || text === null || text === '') return;
  if (typeof text !== 'string' || Array.from(text).length > 100) throw failure('INVALID', '水印文字过长，请缩短后重试');
  if (!text.trim()) return;
  requireCloud();
  await consent(signal);
  const result = await callModeration('text', { text }, { signal });
  cancelled(signal);
  if (!verdict(result)) throw failure('UNAVAILABLE', '水印文字未完成检测，请重试');
}

module.exports = { initialize, checkImages, checkText, assertApproved };
