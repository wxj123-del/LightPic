const config = require('../config/content-safety');
const engine = require('./image-engine');

const APPROVAL_TTL = 25 * 60 * 1000;
const TASK_TTL = 29 * 60 * 1000;
const POLL_TIMEOUT = 45000;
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
function expired() { return Number.isFinite(config.cloudExpiresAt) && config.cloudExpiresAt > 0 && Date.now() >= config.cloudExpiresAt; }
function initialize() {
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
  const response = await request(wx.cloud.callFunction.bind(wx.cloud), {
    name: config.functionName, data: Object.assign({}, data, { action }),
  }, options);
  if (!response || !response.result || typeof response.result.status !== 'string') {
    throw failure('UNAVAILABLE', '内容检测返回异常，请重新检测');
  }
  return response.result;
}
async function consent(signal) {
  cancelled(signal);
  if (consented) return;
  if (!consentRequest) {
    consentRequest = request(wx.showModal.bind(wx), {
      title: '内容安全检测',
      content: '为防止违规内容传播，所选图片、生成的成品及水印文字将发送至微信内容安全服务检测。图片会临时存储在云端，检测结束或任务过期后清理。图片编辑仍在本机完成。是否同意？',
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
  if (result.status === 'reject') throw failure('REJECTED', '内容含违规信息，请更换图片或修改文字');
  if (result.status === 'review') throw failure('REVIEW', '内容仍需审核，暂时无法保存或分享，请更换图片或修改文字');
  if (result.status === 'error') throw Object.assign(failure('UNAVAILABLE', result.code === 'NOT_CONFIGURED'
    ? '内容检测服务尚未配置完成，请联系开发者' : '内容检测失败，请重新检测；持续失败请联系开发者'), { terminal: true });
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
async function waitForPoll(signal) {
  const until = Date.now() + 1500;
  while (Date.now() < until) {
    cancelled(signal);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function checkOne(image, { signal, onWaiting }) {
  cancelled(signal);
  if (isApproved(image)) return;
  const id = key(image);
  let task = tasks.get(id);
  let samplePath;
  try {
    if (task && task.expires <= Date.now()) {
      await abandon(task); tasks.delete(id); task = null;
    }
    if (!task) {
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
      const upload = await request(wx.cloud.uploadFile.bind(wx.cloud), { cloudPath: prepared.cloudPath, filePath: samplePath }, {
        signal, timeout: 45000, late: (result) => removeRemote(result && result.fileID),
      });
      if (!upload || !upload.fileID) throw failure('UNAVAILABLE', '图片上传失败，请重新检测');
      task.fileID = upload.fileID;
      removeLocal(samplePath); samplePath = null;
    }
    cancelled(signal);
    let result = await call('submit', { taskId: task.taskId, fileID: task.fileID }, { signal });
    const deadline = Date.now() + POLL_TIMEOUT;
    while (!verdict(result)) {
      cancelled(signal);
      if (Date.now() >= deadline) throw failure('TIMEOUT', '微信审核仍在进行，请稍后点击重新检测');
      if (onWaiting) onWaiting();
      await waitForPoll(signal);
      result = await call('status', { taskId: task.taskId }, { signal, timeout: Math.min(15000, Math.max(100, deadline - Date.now())) });
    }
    cancelled(signal);
    remember(image);
    tasks.delete(id);
  } catch (error) {
    if (task && (signal && signal.aborted || error.terminal || ['CANCELLED', 'CLOUD_EXPIRED', 'REJECTED', 'REVIEW'].includes(error.code) || !task.fileID)) {
      tasks.delete(id);
      await abandon(task);
    }
    if (signal && signal.aborted) throw failure('CANCELLED', '已取消内容检测');
    throw error;
  } finally { if (samplePath) removeLocal(samplePath); }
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
  for (let i = 0; i < images.length; i++) {
    const notify = (label) => { if (onProgress) onProgress({ completed: i, total: images.length, label: `${label} ${i + 1}/${images.length}` }); };
    notify('检测图片');
    await checkOne(images[i], { signal, onWaiting: () => notify('等待微信审核') });
    if (onProgress) onProgress({ completed: i + 1, total: images.length, label: `检测完成 ${i + 1}/${images.length}` });
  }
}
async function checkText(text, { signal } = {}) {
  if (text === undefined || text === null || text === '') return;
  if (typeof text !== 'string' || Array.from(text).length > 100) throw failure('INVALID', '水印文字过长，请缩短后重试');
  if (!text.trim()) return;
  requireCloud();
  await consent(signal);
  const result = await call('text', { text }, { signal });
  cancelled(signal);
  if (!verdict(result)) throw failure('UNAVAILABLE', '水印文字未完成检测，请重试');
}

module.exports = { initialize, checkImages, checkText, assertApproved };
