const images = require('./image-safety');
const content = require('./content-safety');
const engine = require('./motion-engine');
const { LIMITS, failure } = require('./motion-codec');
const approvals = new Map();

function active(options) { if (options.signal && options.signal.aborted) throw failure('检查已取消', 'CANCELLED'); }
function ensureAvailable() {
  if (!content.initialize()) throw failure('内容检测服务尚未配置，请联系开发者', 'UNAVAILABLE');
}
async function fingerprint(file) {
  const info = await engine.fileInfo(file.path);
  if (info.size !== file.size || !/^[a-f0-9]{32}$/i.test(info.digest || '')) throw failure('文件已变化，请重新生成', 'FILE_CHANGED');
  return info.digest.toLowerCase();
}
async function checkFrames(frames, options) {
  for (let offset = 0; offset < frames.length; offset += 54) {
    active(options);
    await images.checkImages(frames.slice(offset, offset + 54), { signal: options.signal, onProgress: (value) => {
      if (options.onProgress) options.onProgress({ completed: offset + value.completed, total: frames.length,
        label: `正在检查画面 ${Math.min(frames.length, offset + value.completed + 1)}/${frames.length}` });
    } });
  }
  active(options); images.assertReady(frames);
}
async function check(result, options = {}) {
  active(options);
  if (!result || !['gif', 'mp4'].includes(result.format) || !result.frames || result.frames.length < 2
    || result.frames.length > LIMITS.frames || result.frames.length !== result.frameCount
    || new Set(result.frames.map((frame) => frame.path)).size !== result.frameCount
    || result.frames.some((frame) => frame.width !== result.width || frame.height !== result.height)) throw failure('成品画面不完整，请重新生成', 'UNVERIFIED');
  approvals.delete(result.path);
  const digest = await fingerprint(result);
  await checkFrames(result.frames, options);
  if (await fingerprint(result) !== digest) throw failure('文件已变化，请重新生成', 'FILE_CHANGED');
  active(options);
  approvals.set(result.path, { digest, size: result.size, format: result.format, width: result.width, height: result.height,
    frames: result.frames.map((frame) => Object.assign({}, frame)) });
}
async function verify(result, options = {}) {
  active(options);
  const approval = result && approvals.get(result.path);
  if (!approval || approval.size !== result.size || approval.format !== result.format
    || approval.width !== result.width || approval.height !== result.height) throw failure('文件尚未完成检查，请重新生成', 'UNVERIFIED');
  if (await fingerprint(result) !== approval.digest) { approvals.delete(result.path); throw failure('文件已变化，请重新生成', 'FILE_CHANGED'); }
  try { images.assertReady(approval.frames); }
  catch (problem) {
    if (!['UNVERIFIED', 'NOT_CHECKED'].includes(problem.code)) throw problem;
    await checkFrames(approval.frames, options);
  }
  active(options);
  if (await fingerprint(result) !== approval.digest) { approvals.delete(result.path); throw failure('文件已变化，请重新生成', 'FILE_CHANGED'); }
}
function revoke(result) { if (result) approvals.delete(result.path); }

module.exports = { ensureAvailable, check, verify, revoke };
