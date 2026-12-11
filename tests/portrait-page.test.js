const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const loadMedia = require('./helpers/media-access');

const event = (dataset) => ({ currentTarget: { dataset } });
function setup() {
  let definition; const removed = []; const saved = []; const sessions = [];
  const raster = { width: 30, height: 20, data: new Uint8ClampedArray(30 * 20 * 4).fill(255) };
  const wx = { getFileSystemManager: () => ({ unlink: ({ filePath }) => removed.push(filePath) }),
    pageScrollTo() {}, showToast() {}, showModal: (args) => args.success({ confirm: true }),
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
    saveImageToPhotosAlbum: (args) => args.success({}),
  };
  const check = { checkImages: async () => {}, assertReady() {} };
  const history = { addHistory: async (items) => saved.push(items) };
  const support = { supported: true, reason: '' };
  let sequence = 0;
  const engine = { getImageInfo: async (file) => ({ path: file, width: 30, height: 20, size: 100 }),
    readPortraitRaster: async () => raster,
    renderCanvasImage: async () => ({ path: `/result-${sequence++}.png`, width: 30, height: 20, size: 100, format: 'png' }) };
  class Inference {
    constructor() { sessions.push(this); }
    run() { return new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject; }); }
    destroy() { this.destroyed = true; if (this.reject) this.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })); }
  }
  const filename = path.resolve(__dirname, '../miniprogram/pages/portrait/index.js');
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { Page: (value) => { definition = value; }, wx,
    require(name) {
      if (name.includes('image-engine')) return engine;
      if (name.includes('portrait-inference')) return { availability: () => support, PortraitInference: Inference };
      if (name.includes('image-safety')) return check;
      if (name.includes('media-access')) return loadMedia(wx);
      if (name.endsWith('/history')) return history;
      return require(path.resolve(path.dirname(filename), name));
    } });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = (values, callback) => { Object.assign(page.data, values); if (callback) callback(); };
  page.onLoad(); page._resolveReady(); page.measureCanvas = () => {};
  page._canvas = { requestAnimationFrame: () => 1, cancelAnimationFrame() {} };
  const load = async () => { await page.loadPath('/source.png'); page.manualCutout(); };
  return { page, load, wx, check, engine, history, removed, saved, sessions, support, raster };
}

test('cloud-approved portrait processing persists the generated result', async () => {
  const f = setup();
  await f.load();
  await f.page.exportResult();
  assert.ok(f.page.data.result);
  assert.equal(f.saved.length, 1);
  f.page.onUnload();
});

test('unsupported inference and model errors keep the existing image/mask/result without fake success', async () => {
  const { page, load, support, sessions } = setup(); await load(); await page.exportResult();
  const old = page.data.result; const editor = page._editor;
  support.supported = false; support.reason = '需在手机微信中使用'; await page.autoCutout();
  assert.equal(page._editor, editor); assert.equal(page.data.result, old); assert.match(page.data.error, /手机/);
  support.supported = true; const pending = page.autoCutout(); await new Promise(setImmediate);
  sessions.at(-1).reject(new Error('模型不兼容')); await pending;
  assert.equal(page._editor, editor); assert.equal(page.data.maskOrigin, 'manual'); assert.equal(page.data.result, old);
  assert.equal(page.data.busy, false); page.onUnload();
});

test('bad new images retain previous results; unloading during decoding cannot install a new image', async () => {
  const { page, load, engine } = setup(); await load(); await page.exportResult(); const old = page.data.result;
  engine.getImageInfo = async () => { throw new Error('图片无法解码'); }; await page.loadPath('/bad.png');
  assert.equal(page.data.source.path, '/source.png'); assert.equal(page.data.result, old);
  let done; engine.getImageInfo = () => new Promise((resolve) => { done = resolve; });
  const pending = page.loadPath('/late.png'); page.onUnload(); done({ path: '/late.png' }); await pending;
  assert.equal(page.data.source.path, '/source.png'); assert.equal(page._raster, null);
});

test('cancel and unload release pending inference and never replace the previous mask', async () => {
  for (const operation of ['cancel', 'onUnload']) {
    const { page, load, sessions } = setup(); await load(); const mask = page._editor.mask.slice();
    const pending = page.autoCutout(); await new Promise(setImmediate); page[operation](); await pending;
    assert.equal(sessions[0].destroyed, true); assert.equal(page.data.maskOrigin, 'manual');
    if (operation === 'cancel') { assert.deepEqual(page._editor.mask, mask); assert.equal(page.data.busy, false); page.onUnload(); }
  }
});

test('unload before canvas initialization settles any waiting import', async () => {
  const { page } = setup(); page.onLoad(); const pending = page.loadPath('/pending.png');
  await new Promise(setImmediate); page.onUnload(); await pending; assert.equal(page.data.source, null);
});

test('brush edits invalidate exports, undo restores pixels, and editing leaves original comparison', async () => {
  const { page, load, removed } = setup(); await load(); await page.exportResult(); const old = page.data.result.path;
  page.toggleCompare(); page.setTool(event({ tool: 'erase' })); assert.equal(page.data.comparing, false);
  page._view = { x: 0, y: 0, scale: 1 }; page.touchStart({ touches: [{ x: 10, y: 10 }] });
  page.touchMove({ touches: [{ x: 20, y: 10 }] }); page.touchEnd();
  assert.equal(page.data.result, null); assert.ok(removed.includes(old)); assert.equal(page._editor.undoStack.length, 1);
  assert.equal(page._editor.mask[10 * 30 + 15], 0); page.undo(); assert.equal(page._editor.mask[10 * 30 + 15], 255);
  page.redo(); assert.equal(page._editor.mask[10 * 30 + 15], 0);
  page.toggleCompare(); page.manualCutout(); assert.equal(page.data.comparing, false); page.onUnload();
});

test('failed output checks or cancellation clean unfinished files and preserve prior export', async () => {
  for (const cancelled of [false, true]) {
    const { page, load, check, removed, saved } = setup(); await load(); await page.exportResult(); const old = page.data.result;
    check.checkImages = async () => { if (cancelled) page.cancel(); else throw new Error('文件检查失败'); };
    await page.exportResult(); assert.equal(page.data.result, old); assert.ok(removed.includes('/result-1.png'));
    assert.equal(saved.length, 1); assert.equal(page.data.busy, false); page.onUnload();
  }
});

test('all-erased images cannot export; history failure still leaves a usable current PNG', async () => {
  const { page, load, history } = setup(); await load(); page._editor.mask.fill(0);
  await page.exportResult(); assert.equal(page.data.result, null); assert.match(page.data.error, /全部擦除/);
  page._editor.mask.fill(255); history.addHistory = async () => { throw new Error('storage full'); };
  await page.exportResult(); assert.ok(page.data.result); assert.match(page.data.error, /仍可保存或分享/); page.onUnload();
});

test('sharing needs no album permission, locks editing and defers file cleanup until menu closes', async () => {
  const { page, load, wx, removed } = setup(); await load(); await page.exportResult();
  wx.getSetting = () => { throw new Error('sharing must not ask album access'); };
  let menu; wx.showShareImageMenu = (args) => { menu = args; };
  const result = page.data.result; const pending = page.shareResult();
  await new Promise(setImmediate);
  assert.equal(menu.path, result.path);
  page.setBackground(event({ color: '#ffffff' })); assert.equal(page.data.background, '');
  page.onUnload(); assert.equal(removed.length, 0); menu.success({}); await pending; assert.deepEqual(removed, [result.path]);
});

test('share cancel/failure preserves PNG; background changes invalidate it', async () => {
  const { page, load, wx } = setup(); await load(); await page.exportResult(); const result = page.data.result;
  for (const message of ['cancel', 'unavailable']) {
    wx.showShareImageMenu = (args) => args.fail({ errMsg: `showShareImageMenu:fail ${message}` });
    await page.shareResult(); assert.equal(page.data.result, result); assert.equal(page.data.sharing, false);
  }
  page.setBackground(event({ color: '#ffffff' })); assert.equal(page.data.result, null); page.onUnload();
});

test('portrait exports cannot reach album or image sharing without a pass verdict', async () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT', 'REJECTED', 'REVIEW']) {
    const { page, load, wx, check } = setup(); await load(); await page.exportResult();
    const message = ['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : `内容检测${code}`;
    check.assertReady = () => { throw Object.assign(new Error(message), { code }); };
    let nativeCalls = 0;
    wx.getSetting = () => { nativeCalls += 1; };
    wx.showShareImageMenu = () => { nativeCalls += 1; };
    await page.saveResult();
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    page.data.error = '';
    await page.shareResult();
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    assert.equal(nativeCalls, 0);
    page.onUnload();
  }
});

test('coincident pinch points and invalid zoom cannot corrupt the viewport', async () => {
  const { page, load } = setup(); await load(); page._viewport = { width: 300, height: 200 }; page._baseScale = 1;
  page._view = { x: 0, y: 0, scale: 1 }; page.setTool(event({ tool: 'move' }));
  page.touchStart({ touches: [{ x: 5, y: 5 }, { x: 5, y: 5 }] }); assert.equal(page._gesture, null);
  page.scaleView(NaN, 5, 5); page.scaleView(Infinity, 5, 5); assert.equal(page._view.scale, 1); page.onUnload();
});
