const { MODEL, readAlpha } = require('./portrait-mask');
const preparedModels = new WeakMap();
function prepareModelFile(api) {
  if (preparedModels.has(api)) return preparedModels.get(api);
  const pending = new Promise((resolve, reject) => {
    // WeChat's upload whitelist excludes .onnx; restore the bundled bytes locally once per launch.
    const asset = JSON.parse(api.getFileSystemManager().readFileSync(MODEL.path, 'utf8'));
    const bytes = api.base64ToArrayBuffer(asset.base64);
    if (asset.sha256 !== MODEL.sha256 || bytes.byteLength !== 462352) throw new Error('人像模型文件不完整');
    const filePath = `${api.env.USER_DATA_PATH}/lightpic-selfie-segmentation.onnx`;
    api.getFileSystemManager().writeFile({ filePath, data: bytes,
      success: () => resolve(filePath), fail: (error) => reject(nativeFailure(error, '无法准备人像模型，请清理微信存储后重试')) });
  });
  preparedModels.set(api, pending);
  pending.catch(() => { if (preparedModels.get(api) === pending) preparedModels.delete(api); });
  return pending;
}
function failure(code, message) { return Object.assign(new Error(message), { code }); }
function nativeFailure(error, message) {
  return Object.assign(failure('INFERENCE_FAILED', message), { nativeMessage: String(error && (error.errMsg || error.message) || error || '').slice(0, 600) });
}
function availability(api = wx) {
  const device = typeof api.getDeviceInfo === 'function' ? api.getDeviceInfo() : api.getSystemInfoSync();
  if (device.platform === 'devtools') return { supported: false, reason: '自动抠图需在手机微信中使用，开发者工具暂不支持。' };
  if (typeof api.createInferenceSession !== 'function' || (api.canIUse && !api.canIUse('createInferenceSession'))) {
    return { supported: false, reason: '当前微信不支持自动抠图，请升级微信后重试。' };
  }
  return { supported: true, reason: '' };
}
class PortraitInference {
  constructor(api = wx, timeout = 20000) { this.api = api; this.timeout = timeout; this.closed = false; }
  run(values, onPhase = () => {}) {
    if (this.closed) return Promise.reject(failure('CANCELLED', '抠图已取消'));
    if (this.pending) return Promise.reject(failure('BUSY', '正在处理人像，请稍候'));
    const support = availability(this.api);
    if (!support.supported) return Promise.reject(failure('INFERENCE_UNSUPPORTED', support.reason));
    if (!(values instanceof Float32Array) || values.length !== 3 * 256 * 256) return Promise.reject(failure('INVALID_INPUT', '人像采样数据无效'));
    return new Promise((resolve, reject) => {
      const started = Date.now(); let loadedAt; let timer;
      const finish = (error, result) => {
        if (this.pending !== finish) return;
        this.pending = null; clearTimeout(timer);
        const session = this.session; this.session = null;
        if (session) { try { session.destroy(); } catch (_) { /* Native session already released. */ } }
        if (error) reject(error); else resolve(result);
      };
      this.pending = finish;
      timer = setTimeout(() => finish(failure('INFERENCE_TIMEOUT', '本次抠图超时，请稍后重试或使用手动修图')), this.timeout);
      try { onPhase('正在准备人像模型'); } catch (error) { finish(error); return; }
      prepareModelFile(this.api).then((model) => {
        if (this.pending !== finish || this.closed) return;
        try {
          onPhase('正在加载人像模型');
          const session = this.session = this.api.createInferenceSession({ model,
            precisionLevel: 4, allowNPU: false, allowQuantize: false, typicalShape: { pixel_values: [1, 3, 256, 256] } });
          session.onError((error) => finish(nativeFailure(error, '当前设备暂时无法运行人像模型，请升级微信或尝试手动修图')));
          session.onLoad(() => {
            if (this.pending !== finish || this.closed || loadedAt !== undefined) return;
            loadedAt = Date.now();
            try {
              onPhase('正在分离人像与背景');
              const data = values.byteOffset || values.byteLength !== values.buffer.byteLength ? values.slice().buffer : values.buffer;
              Promise.resolve(session.run({ pixel_values: { type: 'float32', data, shape: [1, 3, 256, 256] } })).then((outputs) => {
                if (this.pending !== finish) return;
                try {
                  // Copy before destroying the native session, which may own the returned buffer.
                  const alpha = readAlpha(outputs && outputs[MODEL.output]).slice();
                  finish(null, { alpha, loadMs: loadedAt - started, inferenceMs: Date.now() - loadedAt });
                } catch (error) { finish(error); }
              }, (error) => finish(nativeFailure(error, '人像识别失败，原图已保留，可重试或手动修图')));
            } catch (error) { finish(nativeFailure(error, '当前设备暂时无法执行人像识别')); }
          });
        } catch (error) { finish(nativeFailure(error, '无法加载人像模型，请升级微信后重试')); }
      }, (error) => finish(error.code === 'INFERENCE_FAILED' ? error : nativeFailure(error, '人像模型文件无法读取，请重新进入页面')));
    });
  }
  destroy() {
    this.closed = true;
    if (this.pending) this.pending(failure('CANCELLED', '抠图已取消'));
  }
}
module.exports = { availability, PortraitInference, prepareModelFile };
