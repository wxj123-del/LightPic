const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function setup() {
  let definition;
  const state = { cleaned: [], checked: 0, exports: [], mode: 'pass', converted: 0 };
  const source = { path: 'input.mp4', kind: 'video', width: 96, height: 64, duration: 5, size: 1000, name: '输入视频' };
  const result = { path: 'output.gif', format: 'gif', width: 96, height: 64, duration: 3, size: 2000, frameCount: 30, files: ['output.gif','frame.png'] };
  const native = {
    getDeviceInfo: () => ({ platform: 'ios' }), createVideoDecoder() {}, createMediaRecorder() {}, pageScrollTo() {},
    enableAlertBeforeUnload() {}, disableAlertBeforeUnload() {}, showToast() {},
    chooseMedia: (args) => args.success({ tempFiles: [{ tempFilePath: source.path }] }),
    chooseMessageFile: (args) => args.success({ tempFiles: [{ path: 'input.gif', name: '输入动图.gif' }] }),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/motion/index'), 'utf8'), {
    Page: (page) => { definition = page; }, wx: native,
    require: (path) => {
      if (path.endsWith('motion-engine')) return {
        inspect: async () => { if (state.inspectFailure) throw new Error('invalid'); return source; },
        cleanup: (files) => state.cleaned.push(...files),
        convert: async (_, __, options) => { state.converted++; state.signal = options.signal; if (state.conversion) await state.conversion; return result; },
      };
      if (path.endsWith('motion-codec')) return { DEFAULTS: { start: 0, duration: 3, fps: 10, edge: 360 }, settings() {}, failure: (message, code) => Object.assign(new Error(message), { code }) };
      if (path.endsWith('motion-safety')) return {
        ensureAvailable() { if (state.unavailable) throw new Error('未配置'); },
        async check(_, options) { state.checked++; if (state.review) await state.review; if (state.mode !== 'pass') throw Object.assign(new Error('blocked'), { code: state.mode }); if (options.signal.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' }); },
        async verify() {}, revoke() {},
      };
      return {
        async shareFile(file, options) { await options.assertReady(file); if (state.delivery) await state.delivery; state.exports.push(file); },
        async saveVideo(file, options) { await options.assertReady(file); if (state.delivery) await state.delivery; state.exports.push(file); },
      };
    },
  });
  const page = { ...definition, data: structuredClone(definition.data), _canvas: {} };
  page.setData = (values) => { assert.ok(!page._gone); Object.assign(page.data, values); };
  return { page, state, source, result, native };
}

test('motion results remain private until every frame is checked and unconfigured service never starts conversion', async () => {
  const { page, state, source } = setup(); page._source = source;
  let finish; state.review = new Promise((resolve) => { finish = resolve; });
  const work = page.generate(); await new Promise(setImmediate);
  assert.equal(page.data.result, null); assert.equal(page.data.busy, true);
  finish(); await work;
  assert.equal(page.data.result.format, 'gif'); assert.equal(page.data.busy, false);
  state.unavailable = true; await page.generate();
  assert.equal(state.converted, 1); assert.equal(page.data.error, '未配置');
});

test('motion rejection, cancellation and leaving during conversion clean all candidate files without exposing a result', async () => {
  for (const mode of ['REJECTED','REVIEW','UNAVAILABLE','TIMEOUT']) {
    const { page, state, source } = setup(); page._source = source; state.mode = mode;
    await page.generate(); assert.equal(page.data.result, null); assert.equal(state.cleaned.length, 2);
  }
  for (const leave of [false,true]) {
    const { page, state, source } = setup(); page._source = source;
    let finish; state.conversion = new Promise((resolve) => { finish = resolve; });
    const work = page.generate(); await new Promise(setImmediate);
    if (leave) page.onUnload(); else page.cancel();
    finish(); await work;
    assert.equal(state.signal.aborted, true); assert.equal(page.data.result, null); assert.equal(state.cleaned.length, 2);
  }
});

test('motion source failures retain the previous selection and release the file picker', async () => {
  const { page, state, source } = setup(); page._source = source; state.inspectFailure = true;
  await page.chooseFile();
  assert.equal(page._source, source); assert.equal(page.data.choosing, false); assert.equal(page.data.error, 'invalid');
});

test('motion mode changes clear derived files and all controls stay locked during delivery', async () => {
  const { page, state, source } = setup(); page._source = source; await page.generate();
  let finish; state.delivery = new Promise((resolve) => { finish = resolve; });
  const sending = page.deliver({ currentTarget: { dataset: { action: 'file' } } });
  page.switchMode({ currentTarget: { dataset: { mode: 'gif' } } });
  assert.equal(page.data.mode, 'video'); assert.equal(state.cleaned.length, 0);
  finish(); await sending;
  assert.equal(page.data.sharing, false); assert.equal(state.exports[0].name, 'LightPic-96x64.gif');
  page.switchMode({ currentTarget: { dataset: { mode: 'gif' } } });
  assert.equal(page.data.mode, 'gif'); assert.equal(page.data.source, null); assert.equal(state.cleaned.length, 2);
});

test('leaving during file delivery defers cleanup until the native callback settles', async () => {
  const { page, state, source } = setup(); page._source = source; await page.generate();
  let finish; state.delivery = new Promise((resolve) => { finish = resolve; });
  const sending = page.deliver({ currentTarget: { dataset: { action: 'file' } } });
  await new Promise(setImmediate); page.onUnload();
  assert.equal(state.cleaned.length, 0); assert.equal(page._deliverySignal.aborted, true);
  finish(); await sending;
  assert.equal(state.cleaned.length, 2);
});

test('the developer-tools capability check reports the real video API limitation', () => {
  const { page, native } = setup(); native.getDeviceInfo = () => ({ platform: 'devtools' });
  page.onLoad(); assert.match(page.data.supportReason, /手机微信/);
});
