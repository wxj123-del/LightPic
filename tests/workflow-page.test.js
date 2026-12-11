const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const loadMedia = require('./helpers/media-access');

function setup(overrides = {}) {
  const values = new Map();
  const removed = []; const historyCalls = []; const runs = [];
  const wx = {
    getStorageSync: (key) => values.has(key) ? structuredClone(values.get(key)) : '',
    setStorageSync: (key, value) => values.set(key, structuredClone(value)),
    getFileSystemManager: () => ({ unlink: ({ filePath }) => removed.push(filePath) }),
    setNavigationBarTitle() {}, showToast() {}, pageScrollTo() {},
    showModal: (args) => args.success({ confirm: true, content: '我的流程' }),
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
    saveImageToPhotosAlbum: (args) => args.success(),
  };
  const storageModule = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/workflow-presets'), 'utf8'), { module: storageModule, wx });
  const store = storageModule.exports;
  const result = { path: '/result.png', format: 'png', size: 1000, width: 512, height: 512, label: '头像', targetMet: true, targetKB: 0 };
  const engine = Object.assign({
    getImageInfo: async (path) => ({ path, width: 1200, height: 800, size: 10000 }),
    processWorkflow: async (...args) => { runs.push(args); return [result]; },
  }, overrides);
  const approved = new Set();
  const safetyCalls = { images: [], texts: [] };
  const fingerprint = (image) => [image.path, image.size, image.width, image.height].join('|');
  const safety = {
    async checkImages(images, options = {}) {
      safetyCalls.images.push(images);
      images.forEach((image) => approved.add(fingerprint(image)));
      if (options.onProgress) options.onProgress({ completed: images.length, total: images.length, label: '检查通过' });
    },
    async checkText(text) { safetyCalls.texts.push(text); },
    assertReady(images) {
      if (images.some((image) => !approved.has(fingerprint(image)))) throw Object.assign(new Error('请重新检查图片'), { code: 'UNAPPROVED' });
    },
  };
  let definition;
  const media = loadMedia(wx);
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/workflow/index'), 'utf8'), {
    Page: (page) => { definition = page; }, wx,
    require: (name) => name.includes('tool-directory') ? require('../miniprogram/utils/tool-directory') : name.includes('media-access') ? media : name.includes('image-engine') ? engine : name.includes('workflow-presets') ? store : name.includes('image-safety') ? safety : {
      addHistory: async (outputs, mode) => { historyCalls.push({ outputs, mode }); return outputs; },
    },
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = function(values, callback) {
    for (const [key, value] of Object.entries(values)) {
      const parts = key.split('.'); let owner = this.data;
      for (const part of parts.slice(0, -1)) owner = owner[part];
      owner[parts.at(-1)] = value;
    }
    if (callback) callback();
  };
  page._canvasReady = Promise.resolve({}); page.onLoad({ mode: 'batch' });
  return { page, store, wx, removed, runs, historyCalls, result, values, safety, safetyCalls, approved };
}

const option = (key, value, scope = 'config') => ({ currentTarget: { dataset: { key, scope } }, detail: { value } });

test('cloud-approved workflow output is shown and writes processing history', async () => {
  const f = setup();
  await f.page.loadPaths(['/source.png']);
  f.safety.checkImages = async (images, options) => {
    assert.equal(options.sources[0].path, '/source.png');
    f.safetyCalls.images.push(images);
    for (const image of images) f.approved.add([image.path, image.size, image.width, image.height].join('|'));
    return 'cloud';
  };
  await f.page.process();
  assert.equal(f.page.data.results.length, 1);
  assert.equal(f.historyCalls.length, 1);
});

test('workflow shares an individual result and defers file cleanup until the menu callback on exit', async () => {
  const { page, wx, result, safety, removed } = setup();
  const second = { ...result, path: '/second.png' };
  page.data.results = [result, second]; await safety.checkImages(page.data.results);
  let menu;
  wx.showShareImageMenu = (args) => { menu = args; };
  const event = { currentTarget: { dataset: { index: 1 } } };
  const sharing = page.shareResult(event);
  await new Promise(setImmediate);
  assert.equal(menu.path, second.path); assert.equal(page.locked(), true);
  page.onUnload(); assert.deepEqual(removed, []);
  menu.success({}); await sharing;
  assert.deepEqual(removed, [result.path, second.path]);
});

test('workflow presets save edited parameters, restore independently, and never overwrite builtins', async () => {
  const { page, store, wx } = setup();
  page.changeConfig(option('edge', '900'));
  page.changeConfig(option('watermarkEnabled', true));
  await page.savePreset();
  assert.equal(page.data.customPreset, true);
  assert.equal(page.data.dirty, false);
  assert.equal(store.listPresets().length, 4);
  page.changeConfig(option('edge', '700'));
  page.choosePreset({ detail: { value: 3 } });
  assert.equal(page.data.config.edge, 900);
  assert.equal(store.listPresets()[0].config.edge, 1600);
  wx.showModal = (args) => args.success({ confirm: true, content: '更新名称' });
  await page.savePreset();
  assert.equal(store.listPresets().length, 4);
  assert.equal(page.data.presetName, '更新名称');
  await page.deletePreset();
  assert.equal(store.listPresets().length, 3);
  assert.equal(page.data.customPreset, false);
});

test('PNG clears byte targets and config changes invalidate and clean previous outputs', () => {
  const { page, removed, result } = setup();
  page.data.results = [result];
  page.changeConfig(option('format', 'png'));
  assert.equal(page.data.config.targetKB, 0);
  assert.equal(page.data.results.length, 0);
  assert.deepEqual(removed, ['/result.png']);
  page.changeConfig(option('width', ''));
  assert.equal(page.data.config.width, '');
});

test('variant editor cancellation discards edits and valid saves persist selection and count', async () => {
  const { page, store } = setup();
  await page.loadPaths(['/one.jpg', '/two.jpg']);
  page.switchMode({ currentTarget: { dataset: { mode: 'variants' } } });
  assert.equal(page.data.outputCount, 6);
  page.editVariant({ currentTarget: { dataset: { index: 0 } } });
  page.changeConfig(option('width', 640, 'draft')); page.closeDraft();
  assert.equal(page.data.variants[0].width, 512);
  page.editVariant({ currentTarget: { dataset: { index: 0 } } });
  page.changeConfig(option('width', 640, 'draft')); page.saveVariant();
  assert.equal(store.listVariants()[0].width, 640);
  page.toggleVariants({ detail: { value: ['avatar', 'landscape'] } });
  assert.equal(page.data.outputCount, 4);
  assert.equal(store.listVariants().filter((item) => item.selected).length, 2);
  await page.process();
  assert.equal(page.data.results.length, 1);
});

test('invalid variants remain editable and failed persistence cannot alter active settings', () => {
  const { page, wx } = setup();
  page.editVariant({ currentTarget: { dataset: { index: 0 } } });
  page.changeConfig(option('width', '', 'draft')); page.saveVariant();
  assert.match(page.data.draftError, /宽度/);
  assert.equal(page.data.variants[0].width, 512);
  page.closeDraft();
  wx.setStorageSync = () => { throw new Error('存储空间不足'); };
  page.toggleVariants({ detail: { value: [] } });
  assert.equal(page.data.selectedCount, 3);
  assert.equal(page.data.variantViews.filter((item) => item.selected).length, 3);
  assert.match(page.data.error, /存储空间不足/);
});

test('switching modes repairs invalid fields that are no longer visible', async () => {
  const { page, store } = setup();
  page.changeConfig(option('edge', ''));
  page.changeConfig(option('resizeMode', 'original'));
  assert.equal(store.validateConfig(page.data.config).edge, 1600);
  page.changeConfig(option('watermarkEnabled', true));
  page.changeConfig(option('fontSize', ''));
  page.changeConfig(option('watermarkEnabled', false));
  assert.equal(store.validateConfig(page.data.config).fontSize, 32);
  await page.loadPaths(['/one.jpg']); await page.process();
  assert.equal(page.data.error, '');
  assert.equal(page.data.results.length, 1);
});

test('workflow rejects missing sources and empty selections before invoking the engine', async () => {
  const { page, runs } = setup();
  await page.process(); assert.match(page.data.error, /选择图片/);
  await page.loadPaths(['/one.jpg']);
  page.switchMode({ currentTarget: { dataset: { mode: 'variants' } } });
  page.toggleVariants({ detail: { value: [] } });
  await page.process(); assert.match(page.data.error, /至少选择/);
  assert.equal(runs.length, 0);
  assert.equal(page.data.busy, false);
});

test('batch passes a clean preset snapshot and multi-spec exports only selected variants', async () => {
  const { page, runs, historyCalls } = setup();
  await page.loadPaths(['/one.jpg']);
  page.changeConfig(option('edge', 800));
  await page.process();
  assert.equal(runs[0][2].length, 1);
  assert.equal(runs[0][2][0].edge, 800);
  assert.equal(runs[0][4].signal.aborted, false);
  assert.equal(historyCalls[0].mode, 'batch');
  page.switchMode({ currentTarget: { dataset: { mode: 'variants' } } });
  page.toggleVariants({ detail: { value: ['avatar', 'portrait'] } });
  await page.process();
  assert.deepEqual(Array.from(runs[1][2], (item) => item.id), ['avatar', 'portrait']);
  assert.equal(historyCalls[1].mode, 'variants');
});

test('cancellation discards unchecked outputs and keeps controls locked until the engine settles', async () => {
  let rejectWork;
  const { page, result, historyCalls, removed } = setup({ processWorkflow: () => new Promise((_, reject) => { rejectWork = reject; }) });
  await page.loadPaths(['/one.jpg']);
  const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.data.busy, true);
  page.changeConfig(option('edge', 50));
  assert.equal(page.data.config.edge, 1600);
  page.cancelProcess();
  assert.equal(page.data.busy, true);
  rejectWork(Object.assign(new Error('cancelled'), { partialResults: [result] }));
  await processing;
  assert.equal(page.data.busy, false);
  assert.equal(page.data.results.length, 0);
  assert.match(page.data.error, /处理已取消/);
  assert.equal(historyCalls.length, 0);
  assert.ok(removed.includes(result.path));
});

test('leaving during processing cleans temporary output without persisting hidden results', async () => {
  let finish;
  const { page, result, removed, historyCalls } = setup({ processWorkflow: () => new Promise((resolve) => { finish = resolve; }) });
  await page.loadPaths(['/one.jpg']); const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  page.onUnload(); finish([result]); await processing;
  assert.ok(removed.includes(result.path));
  assert.equal(historyCalls.length, 0);
});

test('import failures preserve previous images and release the importing lock', async () => {
  let broken = false;
  const { page } = setup({ getImageInfo: async (path) => {
    if (broken) throw new Error('读取失败');
    return { path, width: 100, height: 80, size: 1000 };
  } });
  await page.loadPaths(['/one.jpg']); broken = true;
  await page.loadPaths(['/bad.jpg']);
  assert.equal(page.data.images[0].path, '/one.jpg');
  assert.equal(page.data.importing, false);
  assert.match(page.data.importError, /读取失败/);
});

test('album permission dialog locks edits and denied access always releases saving state', async () => {
  const { page, wx, result, safety } = setup();
  page.data.results = [result];
  await safety.checkImages([result]);
  wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': false } });
  wx.showModal = (args) => {
    assert.equal(page.data.saving, true);
    page.changeConfig(option('edge', 32));
    args.success({ confirm: false });
  };
  await page.saveResults({ currentTarget: { dataset: {} } });
  assert.equal(page.data.saving, false);
  assert.equal(page.data.config.edge, 1600);
  assert.equal(page.data.results.length, 1);
});

test('workflow import checks preserve old images and allow the same rejected or timed-out batch to retry', async () => {
  for (const code of ['REJECTED', 'TIMEOUT']) {
    const { page, safety } = setup();
    await page.loadPaths(['/old.jpg']);
    const pass = safety.checkImages;
    let rejectCheck;
    safety.checkImages = (images, options) => {
      assert.equal(page.data.images[0].path, '/old.jpg');
      options.onProgress({ completed: 1, total: 2, label: '等待检查结果' });
      return new Promise((_, reject) => { rejectCheck = reject; });
    };
    const importing = page.loadPaths(['/candidate.jpg'], true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(page.data.importProgress, 50);
    rejectCheck(Object.assign(new Error('图片检查暂未通过'), { code }));
    await importing;
    assert.equal(page.data.images.length, 1);
    assert.equal(page.data.importing, false);
    assert.equal(page.data.importCanRetry, true);
    page.changeConfig(option('quality', 75));
    assert.equal(page.data.importError, '图片检查暂未通过');
    safety.checkImages = pass;
    await page.retryImport();
    assert.deepEqual(Array.from(page.data.images, (image) => image.path), ['/old.jpg', '/candidate.jpg']);
    assert.equal(page.data.importStatus, '');
  }
});

test('workflow cancel and unload during checks block late image publication', async () => {
  for (const unload of [false, true]) {
    const { page, safety } = setup();
    let finish;
    let signal;
    safety.checkImages = (_images, options) => { signal = options.signal; return new Promise((resolve) => { finish = resolve; }); };
    const importing = page.loadPaths(['/candidate.jpg']);
    await new Promise((resolve) => setImmediate(resolve));
    if (unload) {
      page.onUnload(); page.setData = () => assert.fail('unloaded page received setData');
    } else page.cancelImport();
    assert.equal(signal.aborted, true);
    finish(); await importing;
    assert.equal(page.data.images.length, 0);
    if (!unload) assert.equal(page.data.importCanRetry, true);
  }
});

test('workflow refuses unapproved sources and checks all distinct enabled watermark texts before generation', async () => {
  const { page, safety, runs, historyCalls, approved } = setup();
  await page.loadPaths(['/one.jpg']);
  approved.clear(); await page.process();
  assert.equal(runs.length, 0);
  assert.equal(page.data.importCanRetry, true);
  await page.retryImport();
  page.switchMode({ currentTarget: { dataset: { mode: 'variants' } } });
  page.data.variants[0].watermarkEnabled = true; page.data.variants[0].watermarkText = '相同水印';
  page.data.variants[1].watermarkEnabled = true; page.data.variants[1].watermarkText = '相同水印';
  page.data.variants[2].watermarkEnabled = true; page.data.variants[2].watermarkText = '另一水印';
  const texts = [];
  safety.checkText = async (text) => {
    texts.push(text);
    if (text === '另一水印') throw Object.assign(new Error('内容含违规信息'), { code: 'REJECTED' });
  };
  await page.process();
  assert.deepEqual(texts, ['相同水印', '另一水印']);
  assert.equal(runs.length, 0); assert.equal(historyCalls.length, 0);
  assert.equal(page.data.busy, false); assert.equal(page.data.error, '内容含违规信息');
});

test('cancelling workflow watermark checks prevents rendering and releases the busy state', async () => {
  const { page, safety, runs, historyCalls } = setup();
  await page.loadPaths(['/one.jpg']); page.changeConfig(option('watermarkEnabled', true));
  let finish;
  safety.checkText = () => new Promise((resolve) => { finish = resolve; });
  const processing = page.process();
  page.cancelProcess(); finish(); await processing;
  assert.equal(runs.length, 0); assert.equal(historyCalls.length, 0);
  assert.equal(page.data.busy, false); assert.match(page.data.error, /取消/);
});

test('workflow rejects generated output without exposing, storing or leaking the temporary file', async () => {
  const { page, safety, result, removed, historyCalls } = setup();
  await page.loadPaths(['/one.jpg']);
  let rejectCheck;
  safety.checkImages = () => new Promise((_, reject) => { rejectCheck = reject; });
  const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.data.results.length, 0); assert.equal(historyCalls.length, 0);
  rejectCheck(Object.assign(new Error('成品检查超时'), { code: 'TIMEOUT' }));
  await processing;
  assert.equal(page.data.results.length, 0); assert.equal(historyCalls.length, 0);
  assert.ok(removed.includes(result.path));
  assert.match(page.data.error, /成品检查超时/); assert.equal(page.data.busy, false);
});

test('unloading during workflow output checks discards late results and expired outputs cannot save', async () => {
  const { page, safety, result, removed, historyCalls } = setup();
  await page.loadPaths(['/one.jpg']);
  let finish;
  safety.checkImages = () => new Promise((resolve) => { finish = resolve; });
  const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  page.onUnload(); page.setData = () => assert.fail('unloaded page received setData');
  finish(); await processing;
  assert.equal(historyCalls.length, 0); assert.ok(removed.includes(result.path));
  const other = setup();
  await other.page.loadPaths(['/one.jpg']); await other.page.process();
  other.approved.clear();
  other.wx.getSetting = () => assert.fail('album access requested for expired approval');
  await other.page.saveResults({ currentTarget: { dataset: {} } });
  assert.equal(other.page.data.saving, false);
  assert.match(other.page.data.error, /重新生成/);
});

test('workflow save and share stay closed for every non-pass safety outcome', async () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT', 'REJECTED', 'REVIEW']) {
    const { page, wx, safety, result } = setup();
    const message = ['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : `内容检测${code}`;
    safety.assertReady = () => { throw Object.assign(new Error(message), { code }); };
    let nativeCalls = 0;
    wx.getSetting = () => { nativeCalls += 1; };
    wx.showShareImageMenu = () => { nativeCalls += 1; };
    page.data.results = [result];
    const event = { currentTarget: { dataset: { index: 0 } } };
    await page.saveResults(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    page.data.error = '';
    await page.shareResult(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    assert.equal(nativeCalls, 0);
  }
});
