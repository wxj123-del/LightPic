const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { PortraitInference, availability, prepareModelFile } = require('../miniprogram/utils/portrait-inference');
function setup(timeout) {
  const sessions = [];
  const fileSystem = { readFileSync: () => JSON.stringify(require('../miniprogram/models/selfie-segmentation.json')),
    writeFile(options) { api.file = options; options.success(); } };
  const api = { getDeviceInfo: () => ({ platform: 'ios' }), canIUse: () => true,
    env: { USER_DATA_PATH: '/local' }, base64ToArrayBuffer(value) { const b = Buffer.from(value, 'base64'); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); },
    getFileSystemManager: () => fileSystem,
    createInferenceSession(options) {
      const session = { options, destroyed: 0, onLoad(fn) { this.load = fn; }, onError(fn) { this.error = fn; },
        run(input) { this.input = input; return new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); }, destroy() { this.destroyed++; } };
      sessions.push(session); return session;
    } };
  return { api, sessions, inference: new PortraitInference(api, timeout) };
}
const input = () => new Float32Array(3 * 256 * 256);
const output = () => ({ alphas: { shape: [1, 1, 256, 256], type: 'float32', data: new Float32Array(65536).fill(0.5).buffer } });
const prepared = () => new Promise(setImmediate);

test('packaged JSON restores exact licensed ONNX bytes locally and reuses one bounded file', async () => {
  const { api } = setup(); const file = await prepareModelFile(api);
  assert.equal(file, '/local/lightpic-selfie-segmentation.onnx');
  assert.equal(crypto.createHash('sha256').update(Buffer.from(api.file.data)).digest('hex'), '3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad');
  api.getFileSystemManager = () => { throw new Error('must not rewrite a model in use'); };
  assert.equal(await prepareModelFile(api), file);
});

test('failed local model writes can retry; cancelling before a write finishes never creates a session', async () => {
  const { api, inference, sessions } = setup(); let write;
  api.getFileSystemManager().writeFile = (args) => { write = args; };
  const pending = inference.run(input()); inference.destroy(); await assert.rejects(pending, { code: 'CANCELLED' });
  write.success(); await prepared(); assert.equal(sessions.length, 0);
  const other = setup(); other.api.getFileSystemManager().writeFile = (args) => args.fail({ errMsg: 'storage full' });
  await assert.rejects(prepareModelFile(other.api), /存储/);
  other.api.getFileSystemManager().writeFile = (args) => args.success(); assert.ok(await prepareModelFile(other.api));
});

test('simulator or unavailable API is reported without generating a fake successful mask', async () => {
  const { api, sessions, inference } = setup(); api.getDeviceInfo = () => ({ platform: 'devtools' });
  assert.equal(availability(api).supported, false); await assert.rejects(inference.run(input()), { code: 'INFERENCE_UNSUPPORTED' });
  assert.equal(sessions.length, 0); api.getDeviceInfo = () => ({ platform: 'android' }); api.createInferenceSession = undefined;
  assert.equal(availability(api).supported, false);
});
test('real tensor names and shapes reach native API; output is copied before session destruction', async () => {
  const { inference, sessions } = setup(); const pending = inference.run(input()); await prepared(); const s = sessions[0];
  assert.equal(s.options.model, '/local/lightpic-selfie-segmentation.onnx'); assert.equal(s.options.allowNPU, false);
  assert.equal(s.input, undefined); s.load(); assert.deepEqual(s.input.pixel_values.shape, [1, 3, 256, 256]);
  const result = output(); s.resolve(result); const actual = await pending;
  new Float32Array(result.alphas.data).fill(0); assert.equal(actual.alpha[0], 0.5); assert.equal(s.destroyed, 1);
});
test('subarray inputs send exactly one image instead of the larger backing buffer', async () => {
  const { inference, sessions } = setup(); const values = new Float32Array(3 * 256 * 256 + 2); values[0] = 123;
  const pending = inference.run(values.subarray(1, -1)); await prepared(); sessions[0].load();
  assert.equal(sessions[0].input.pixel_values.data.byteLength, 3 * 256 * 256 * 4);
  assert.equal(new Float32Array(sessions[0].input.pixel_values.data)[0], 0); sessions[0].resolve(output()); await pending;
});
test('loading and inference cancellation release the model and ignore late callbacks', async () => {
  for (const loaded of [false, true]) {
    const { inference, sessions } = setup(); const pending = inference.run(input()); await prepared(); const s = sessions[0];
    if (loaded) s.load(); inference.destroy(); await assert.rejects(pending, { code: 'CANCELLED' });
    s.load(); if (s.resolve) s.resolve(output()); assert.equal(s.destroyed, 1);
    await assert.rejects(inference.run(input()), { code: 'CANCELLED' });
  }
});
test('errors and timeouts release the session and keep the native diagnostic', async () => {
  const { inference, sessions } = setup(); let pending = inference.run(input());
  await prepared();
  sessions[0].error({ errMsg: 'unsupported operator' });
  await assert.rejects(pending, (e) => e.code === 'INFERENCE_FAILED' && e.nativeMessage === 'unsupported operator');
  assert.equal(sessions[0].destroyed, 1);
  const slow = setup(10); pending = slow.inference.run(input());
  await assert.rejects(pending, { code: 'INFERENCE_TIMEOUT' }); assert.equal(slow.sessions[0].destroyed, 1);
});
test('concurrent runs are rejected; a previous native callback cannot disrupt a later run', async () => {
  const { inference, sessions } = setup(); const first = inference.run(input()); await prepared(); const old = sessions[0];
  await assert.rejects(inference.run(input()), { code: 'BUSY' }); old.load(); old.resolve(output()); await first;
  const second = inference.run(input()); await prepared(); old.error({ errMsg: 'late error' }); old.load();
  sessions[1].load(); sessions[1].resolve(output()); assert.equal((await second).alpha[0], 0.5); assert.equal(sessions[1].destroyed, 1);
});
test('malformed outputs are rejected and do not become a usable portrait mask', async () => {
  const { inference, sessions } = setup(); const pending = inference.run(input()); await prepared(); sessions[0].load(); sessions[0].resolve({});
  await assert.rejects(pending, /输出格式/); assert.equal(sessions[0].destroyed, 1);
});
