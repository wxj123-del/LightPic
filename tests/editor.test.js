const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const engine = require('../miniprogram/utils/image-engine');
const geometry = require('../miniprogram/utils/geometry');
const loadMedia = require('./helpers/media-access');

function pageWith(overrides = {}, timers = { setTimeout, clearTimeout }) {
  let definition;
  const calls = [];
  const platform = {
    setNavigationBarTitle() {}, nextTick() {}, pageScrollTo() {}, showToast() {},
    getWindowInfo: () => ({ windowWidth: 375 }),
    showModal: (options) => options.success({ confirm: true }),
    canvasToTempFilePath: (options) => options.success({ tempFilePath: '/preview.png' }),
    env: { USER_DATA_PATH: '/userdata' },
    getFileSystemManager: () => ({
      copyFile: ({ success }) => success(),
      unlink: ({ filePath }) => calls.push({ deleted: filePath }),
    }),
  };
  const history = { addHistory: async (results) => { calls.push(results); return results; } };
  const media = loadMedia(platform);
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
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/editor/index.js'), 'utf8'), {
    require: (name) => name.includes('media-access') ? media : name.includes('image-engine') ? Object.assign({}, engine, overrides) : name.includes('image-effects') ? require('../miniprogram/utils/image-effects') : name.includes('image-safety') ? safety : name.includes('history') ? history : geometry,
    wx: platform, Page: (value) => { definition = value; }, ...timers,
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = function(values) {
    for (const [key, value] of Object.entries(values)) {
      const parts = key.split('.'); let owner = this.data;
      for (const part of parts.slice(0, -1)) owner = owner[part];
      owner[parts.at(-1)] = value;
    }
  };
  page.data.active = { id: 'a', path: '/source.png', width: 1200, height: 800, size: 10000 };
  page.data.images = [page.data.active]; page._canvasReady = Promise.resolve({});
  approved.add(fingerprint(page.data.active));
  page._frame = { width: 300, height: 200, scale: 0.25 };
  return { page, calls, platform, safety, safetyCalls, approved };
}

test('cloud-approved editor results can enter history and be saved', async () => {
  const output = { path: '/approved.png', width: 100, height: 100, size: 1000, format: 'png' };
  const f = pageWith({ processImages: async () => [output] });
  f.safety.checkImages = async (images, options) => {
    assert.ok(options.sources.length);
    images.forEach((image) => f.approved.add([image.path, image.size, image.width, image.height].join('|')));
    return 'cloud';
  };
  const saves = [];
  f.platform.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
  f.platform.saveImageToPhotosAlbum = (args) => { saves.push(args.filePath); args.success({}); };
  await f.page.process();
  assert.equal(f.page.data.results.length, 1);
  assert.equal(f.calls.filter(Array.isArray).length, 1);
  await f.page.saveResults({ currentTarget: { dataset: { index: 0 } } });
  assert.equal(f.page.data.results.length, 1);
  assert.deepEqual(saves, [output.path]);
  assert.equal(f.page.data.error, '');
});

test('home opens repair directly and automatic enhancement can be turned off and reset', async () => {
  const { page } = pageWith();
  page.schedulePixelPreview = () => {};
  page.onLoad({ tool: 'redact', effect: 'repair' });
  assert.equal(page.data.options.redactMode, 'repair');
  await page.resetOptions();
  assert.equal(page.data.options.redactMode, 'repair');
  page.setTool('adjust');
  assert.equal(page.data.filters.length, 8);
  for (const value of [true, false, true]) {
    page.toggleAutoEnhance({ detail: { value } });
    assert.equal(page.data.options.autoEnhance, value);
  }
  await page.resetOptions();
  assert.equal(page.data.options.autoEnhance, false);
});

test('editor shares the selected result, locks edits and preserves images when sharing is cancelled', async () => {
  const { page, platform, safety, calls } = pageWith();
  const result = { ...page.data.active, path: '/output.png' };
  page.data.results = [result]; await safety.checkImages([result]);
  let menu;
  platform.showShareImageMenu = (args) => { menu = args; };
  const event = { currentTarget: { dataset: { index: 0 } } };
  const sharing = page.shareResult(event);
  assert.equal(page.data.sharing, true);
  await new Promise(setImmediate);
  assert.equal(menu.path, result.path);
  page.updateOption('quality', 20); await page.saveResults(event);
  assert.notEqual(page.data.options.quality, 20);
  assert.equal(page.data.results.length, 1);
  menu.fail({ errMsg: 'showShareImageMenu:fail cancel' }); await sharing;
  assert.equal(page.data.sharing, false); assert.equal(page.data.error, '');
  assert.equal(page.data.results.length, 1); assert.deepEqual(calls, []);
});

test('crop preset and drag preserve ratio and clamp within source edges', () => {
  const { page } = pageWith();
  page.setRatio({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(page._crop.width, page._crop.height);
  page.cropStart({ touches: [{ clientX: 10, clientY: 10 }], currentTarget: { dataset: {} } });
  page.cropMove({ touches: [{ clientX: 2000, clientY: -2000 }] });
  assert.equal(page._crop.x, 400); assert.equal(page._crop.y, 0);
  page.cropEnd();
  page.cropStart({ touches: [{ clientX: 100, clientY: 100 }], currentTarget: { dataset: { corner: 'se' } } });
  page.cropMove({ touches: [{ clientX: -200, clientY: 80 }] });
  assert.equal(page._crop.width, page._crop.height);
  assert.ok(page._crop.width > 0 && page._crop.x + page._crop.width <= 1200);
});

test('PNG clears JPEG-only target and rotation keeps locked dimensions consistent', () => {
  const { page } = pageWith();
  page.data.targetIndex = 1; page.data.options.targetKB = 200;
  page.updateOption('format', 'png');
  assert.equal(page.data.options.targetKB, 0); assert.equal(page.data.targetIndex, 0);
  page.data.tool = 'resize'; page.data.options.width = 1200; page.data.options.height = 800;
  page.transform({ currentTarget: { dataset: { key: 'rotation' } } });
  assert.equal(page.data.options.width, 800); assert.equal(page.data.options.height, 1200);
  page.changeOption({ currentTarget: { dataset: { key: 'width' } }, detail: { value: '400' } });
  assert.equal(page.data.options.height, 600);
});

test('switching to pixelation clears the displayed JPEG target as well as its value', () => {
  const { page } = pageWith();
  page.data.targetIndex = 2;
  page.data.options.targetKB = 500;
  page.setTool('pixelate');
  assert.equal(page.data.options.targetKB, 0);
  assert.equal(page.data.targetIndex, 0);
  page.setTool('compress');
  assert.equal(page.data.targetLabels[page.data.targetIndex], '不限体积');
});

test('extreme aspect ratios never round a locked dimension to zero', () => {
  const { page } = pageWith();
  page.data.tool = 'resize';
  page.data.active = { ...page.data.active, width: 1, height: 64000 };
  page.changeOption({ currentTarget: { dataset: { key: 'width' } }, detail: { value: '1' } });
  assert.equal(page.data.options.width, 1);
  assert.equal(page.data.options.height, 4096);
});

test('late layout callbacks ignore removed images and unloaded pages', () => {
  for (const unload of [false, true]) {
    const { page, platform } = pageWith();
    let callback;
    platform.nextTick = (fn) => fn();
    page.createSelectorQuery = () => ({ select() { return this; }, boundingClientRect(fn) { callback = fn; return this; }, exec() {} });
    page.measureFrame();
    if (unload) page._gone = true;
    else page.data.active = null;
    page.setData = () => assert.fail('a stale layout callback must not update the page');
    assert.doesNotThrow(() => callback({ width: 300, height: 240 }));
  }
});

test('saving or importing locks editing handlers and target selectors', () => {
  for (const state of ['saving', 'importing', 'busy']) {
    const { page } = pageWith();
    page.data[state] = true;
    const before = structuredClone(page.data);
    page.switchTool({ currentTarget: { dataset: { id: 'crop' } } });
    page.setTarget({ detail: { value: 2 } });
    page.transform({ currentTarget: { dataset: { key: 'rotation' } } });
    page.changeOption({ currentTarget: { dataset: { key: 'quality' } }, detail: { value: 20 } });
    page.removeImage();
    assert.deepEqual(page.data, before);
  }
});

test('collage preview fits the measured stage and uses the export layout including gaps', () => {
  const { page } = pageWith();
  page.data.tool = 'collage'; page.data.options.collageLayout = 'vertical';
  page.data.images = [page.data.active, Object.assign({}, page.data.active, { id: 'b' })];
  page._previewBounds = { width: 311, height: 156 };
  page.updateCollage();
  const plan = geometry.collagePlan(2, page.data.options);
  const scale = Math.min(311 / plan.width, 156 / plan.height);
  assert.equal(page.data.collageCells.length, 2);
  assert.ok(page.data.collageStyle.includes(`height:${plan.height * scale}px`));
  assert.ok(page.data.collageCells[1].style.includes(`top:${plan.cells[1].y * scale}px`));
});

test('failed batch preserves completed outputs and persists them', async () => {
  const partial = { path: '/finished.jpg', width: 40, height: 40, size: 1024, format: 'jpg' };
  const { page, calls } = pageWith({ processImages: async () => { throw Object.assign(new Error('broken input'), { partialResults: [partial] }); } });
  await page.process();
  assert.equal(page.data.busy, false); assert.equal(page.data.results[0].path, '/finished.jpg');
  assert.equal(calls[0].length, 1); assert.match(page.data.error, /部分图片处理失败/);
});

test('compression that grows is reported truthfully, without a claimed reduction', async () => {
  const output = { path: '/result.jpg', width: 1200, height: 800, size: 15000, format: 'jpg' };
  const { page } = pageWith({ processImages: async () => [output] });
  await page.process();
  assert.match(page.data.resultSummary, /增加 50%/);
  assert.equal(page.data.busy, false);
});

test('parameter changes clean generated files and unloading cleans retained results', async () => {
  const output = { path: '/result.jpg', width: 1200, height: 800, size: 1000, format: 'jpg' };
  const { page, calls } = pageWith({ processImages: async () => [output] });
  await page.process();
  page.updateOption('quality', 30);
  assert.ok(calls.some((call) => call.deleted === output.path));
  await page.process();
  page.onUnload();
  assert.equal(calls.filter((call) => call.deleted === output.path).length, 2);
});

test('a generated result reused as a source survives parameter edits until the source is removed', async () => {
  const output = { path: '/result.jpg', width: 1200, height: 800, size: 1000, format: 'jpg' };
  const { page, calls } = pageWith({ processImages: async () => [output], getImageInfo: async () => output });
  await page.process();
  await page.loadPaths([output.path]);
  page.updateOption('quality', 30);
  assert.ok(!calls.some((call) => call.deleted === output.path));
  page.removeImage();
  assert.ok(calls.some((call) => call.deleted === output.path));
});

test('import failure preserves existing selection and clears import lock', async () => {
  const { page } = pageWith({ getImageInfo: async () => { throw new Error('bad file'); } });
  await page.loadPaths(['/broken.jpg']);
  assert.equal(page.data.images[0].id, 'a');
  assert.equal(page.data.importing, false);
  assert.match(page.data.importError, /图片读取失败/);
});

test('selecting another crop source invalidates the previous image result', () => {
  const { page } = pageWith();
  page.data.tool = 'crop';
  page.data.images.push({ id: 'b', path: '/second.png', width: 800, height: 1200, size: 20000 });
  page.data.results = [{ path: '/first-cropped.jpg' }];
  page.selectImage({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(page.data.active.id, 'b');
  assert.equal(page.data.results.length, 0);
});

test('history sources get independent working copies that survive history eviction', async () => {
  const { page, calls } = pageWith();
  const path = await page.copyHistorySource('/userdata/lightpic-history/oldest.jpg');
  assert.match(path, /^\/userdata\/lightpic-working-.*\.jpg$/);
  assert.equal(page._workingCopies.length, 1);
  const local = await page.copyHistorySource('/images/sample.jpg');
  assert.equal(local, '/images/sample.jpg');
  page.onUnload();
  assert.equal(calls[0].deleted, path);
  assert.equal(page._workingCopies.length, 0);
});

test('pixelate selects lossless output and changing block size invalidates old exports', () => {
  const { page } = pageWith();
  page.data.options.targetKB = 200;
  page.setTool('pixelate');
  assert.equal(page.data.options.format, 'png');
  assert.equal(page.data.options.targetKB, 0);
  assert.equal(page.data.canBatch, true);
  page.data.results = [{ path: '/previous.png' }];
  page.changeOption({ currentTarget: { dataset: { key: 'pixelSize' } }, detail: { value: '48' } });
  assert.equal(page.data.options.pixelSize, 48);
  assert.equal(page.data.results.length, 0);
  assert.equal(page.data.pixelPreviewBusy, true);
  page.onUnload();
});

test('a superseded pixel preview cannot overwrite the latest state', async () => {
  let finish;
  const { page } = pageWith({ renderPixelatedPreview: () => new Promise((resolve) => { finish = resolve; }) });
  page.data.tool = 'pixelate'; page._pixelVersion = 1;
  page.createSelectorQuery = () => {
    const query = { select: () => query, fields: () => query, exec: (cb) => cb([{ node: {} }]) };
    return query;
  };
  const rendering = page.renderPixelPreview();
  await new Promise((resolve) => setImmediate(resolve));
  page.cancelPixelPreview(); page.data.tool = 'crop';
  finish({ width: 720, height: 480 });
  await rendering;
  assert.equal(page.data.pixelPreviewReady, false);
  assert.equal(page._pixelRendering, false);
});

test('pixel preview creates a display image without adding output history', async () => {
  const { page, calls } = pageWith({ renderPixelatedPreview: async () => ({ width: 720, height: 480 }) });
  page.data.tool = 'pixelate'; page._pixelVersion = 1;
  page.createSelectorQuery = () => {
    const query = { select: () => query, fields: () => query, exec: (cb) => cb([{ node: {} }]) };
    return query;
  };
  await page.renderPixelPreview();
  assert.equal(page.data.pixelPreviewReady, true);
  assert.equal(page.data.pixelPreviewBusy, false);
  assert.equal(page.data.pixelPreviewStyle, 'width:300px;height:200px;');
  assert.equal(page.data.pixelPreviewPath, '/preview.png');
  assert.equal(calls.length, 0);
  page.onUnload();
  assert.equal(calls[0].deleted, '/preview.png');
});

test('pixel image switches hide stale previews and recalculate rotated comparison', () => {
  const { page } = pageWith();
  page.data.tool = 'pixelate'; page.data.options.rotation = 90;
  page.data.images.push({ id: 'b', path: '/square.png', width: 800, height: 800 });
  page.data.pixelPreviewReady = true;
  page.updateImageTransform();
  assert.match(page.data.imageTransform, /0\.666/);
  page.selectImage({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(page.data.pixelPreviewReady, false);
  assert.equal(page.data.imageTransform, 'transform:rotate(90deg) scale(1,1);');
  page.onUnload();
});

test('resetting pixelation restores default block size and lossless transparency', async () => {
  const { page } = pageWith();
  page.data.tool = 'pixelate'; page.data.options.format = 'jpg'; page.data.options.pixelSize = 64;
  await page.resetOptions();
  assert.equal(page.data.options.format, 'png');
  assert.equal(page.data.options.pixelSize, 24);
  page.onUnload();
});

test('timed-out previews keep native canvas locked and remove late output', async () => {
  let expire;
  let exportOptions;
  const { page, platform, calls } = pageWith({}, {
    setTimeout(callback) { expire = callback; return 1; }, clearTimeout() {},
  });
  page.data.tool = 'pixelate';
  platform.canvasToTempFilePath = (options) => { exportOptions = options; };
  const pending = page.exportPixelPreview({}, { width: 720, height: 480 });
  const rejection = assert.rejects(pending, /预览超时/);
  expire();
  await rejection;
  assert.equal(page._pixelExportPending, true);
  await page.renderPixelPreview();
  assert.equal(page.data.pixelPreviewBusy, false);
  assert.match(page.data.pixelPreviewError, /仍在完成/);
  exportOptions.success({ tempFilePath: '/late-preview.png' });
  assert.equal(page._pixelExportPending, false);
  assert.equal(calls[0].deleted, '/late-preview.png');
  assert.equal(page.data.pixelPreviewReady, false);
});

test('synchronous native preview failures release the lock and allow another export', async () => {
  const { page, platform } = pageWith();
  platform.canvasToTempFilePath = () => { throw new Error('native unavailable'); };
  await assert.rejects(page.exportPixelPreview({}, { width: 720, height: 480 }), /native unavailable/);
  assert.equal(page._pixelExportPending, false);
  platform.canvasToTempFilePath = (options) => options.success({ tempFilePath: '/retry.png' });
  assert.equal((await page.exportPixelPreview({}, { width: 720, height: 480 })).tempFilePath, '/retry.png');
});

test('image checks keep candidates private, report progress and allow retry after rejection or timeout', async () => {
  for (const code of ['REJECTED', 'REVIEW', 'TIMEOUT', 'UNAVAILABLE']) {
    const { page, safety } = pageWith({ getImageInfo: async (path) => ({ path, width: 400, height: 300, size: 1024 }) });
    const original = page.data.images[0];
    const pass = safety.checkImages;
    let rejectCheck;
    safety.checkImages = (images, options) => {
      assert.equal(page.data.images[0], original);
      assert.equal(page.data.importing, true);
      options.onProgress({ completed: 1, total: 2, label: '正在检查第 2 张' });
      return new Promise((_, reject) => { rejectCheck = reject; });
    };
    const importing = page.loadPaths(['/candidate.jpg']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(page.data.importProgress, 50);
    assert.equal(page.data.importLabel, '正在检查第 2 张');
    const message = ['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : '图片检查暂未完成';
    rejectCheck(Object.assign(new Error(message), { code }));
    await importing;
    assert.equal(page.data.images[0], original);
    assert.equal(page.data.importing, false);
    assert.equal(page.data.importCanRetry, true);
    assert.equal(page.data.importStatus, 'failed');
    page.updateOption('quality', 65);
    assert.equal(page.data.importError, message);
    safety.checkImages = pass;
    await page.retryImport();
    assert.equal(page.data.images[0].path, '/candidate.jpg');
    assert.equal(page.data.importCanRetry, false);
    assert.equal(page._pendingImport, null);
  }
});

test('unloading or cancelling an image check never imports late-approved candidates', async () => {
  for (const unload of [false, true]) {
    const { page, safety } = pageWith({ getImageInfo: async (path) => ({ path, width: 400, height: 300, size: 1024 }) });
    let finish;
    let signal;
    safety.checkImages = (_images, options) => { signal = options.signal; return new Promise((resolve) => { finish = resolve; }); };
    const importing = page.loadPaths(['/candidate.jpg']);
    await new Promise((resolve) => setImmediate(resolve));
    if (unload) {
      page.onUnload();
      page.setData = () => assert.fail('unloaded page received setData');
    } else page.cancelImport();
    assert.equal(signal.aborted, true);
    finish(); await importing;
    assert.equal(page.data.images[0].path, '/source.png');
    if (!unload) {
      assert.equal(page.data.importing, false);
      assert.equal(page.data.importCanRetry, true);
      assert.match(page.data.importError, /取消/);
    }
  }
});

test('unapproved input cannot invoke the engine and can be rechecked from the import status', async () => {
  let runs = 0;
  const { page, approved } = pageWith({ processImages: async () => { runs += 1; return []; } });
  approved.clear();
  await page.process();
  assert.equal(runs, 0);
  assert.equal(page.data.importCanRetry, true);
  assert.match(page.data.importError, /重新检查/);
  await page.retryImport();
  assert.equal(page.data.importStatus, '');
});

test('watermark rejection and cancellation block both rendering and history writes', async () => {
  let runs = 0;
  const { page, safety, calls } = pageWith({ processImages: async () => { runs += 1; return []; } });
  page.data.tool = 'watermark';
  safety.checkText = async () => { throw Object.assign(new Error('内容含违规信息'), { code: 'REJECTED' }); };
  await page.process();
  assert.equal(runs, 0); assert.equal(calls.length, 0);
  assert.equal(page.data.busy, false); assert.equal(page.data.error, '内容含违规信息');
  let finish;
  safety.checkText = () => new Promise((resolve) => { finish = resolve; });
  const processing = page.process();
  page.cancelProcess(); finish(); await processing;
  assert.equal(runs, 0); assert.equal(calls.length, 0);
  assert.equal(page.data.busy, false); assert.match(page.data.error, /取消/);
});

test('generated outputs stay private until approved and rejected results are removed without history', async () => {
  const output = { path: '/rendered.jpg', width: 400, height: 300, size: 1024, format: 'jpg' };
  const { page, safety, calls } = pageWith({ processImages: async () => [output] });
  let rejectCheck;
  safety.checkImages = () => new Promise((_, reject) => { rejectCheck = reject; });
  const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(page.data.busy, true);
  assert.equal(page.data.results.length, 0);
  assert.equal(calls.length, 0);
  rejectCheck(Object.assign(new Error('内容含违规信息'), { code: 'REJECTED' }));
  await processing;
  assert.equal(page.data.busy, false);
  assert.equal(page.data.results.length, 0);
  assert.equal(page.data.error, '内容含违规信息');
  assert.deepEqual(calls, [{ deleted: '/rendered.jpg' }]);
});

test('cancelled output checks discard late results and expired results cannot save to album', async () => {
  const output = { path: '/rendered.jpg', width: 400, height: 300, size: 1024, format: 'jpg' };
  const { page, safety, calls, platform, approved } = pageWith({ processImages: async () => [output] });
  let finish;
  const pass = safety.checkImages;
  safety.checkImages = () => new Promise((resolve) => { finish = resolve; });
  const processing = page.process();
  await new Promise((resolve) => setImmediate(resolve));
  page.cancelProcess(); finish(); await processing;
  assert.equal(page.data.results.length, 0);
  assert.deepEqual(calls, [{ deleted: '/rendered.jpg' }]);
  safety.checkImages = pass;
  await page.process();
  approved.clear();
  platform.getSetting = () => assert.fail('album access requested for expired approval');
  await page.saveResults({ currentTarget: { dataset: {} } });
  assert.equal(page.data.results.length, 0);
  assert.match(page.data.error, /重新生成/);
});

test('album denial keeps editor outputs available and retry saves after authorization', async () => {
  const output = { path: '/rendered.jpg', width: 400, height: 300, size: 1024, format: 'jpg' };
  const { page, platform, calls } = pageWith({ processImages: async () => [output] });
  await page.process();
  platform.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': false } });
  platform.openSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
  platform.showModal = (args) => args.success({ confirm: false });
  let saved = 0;
  platform.saveImageToPhotosAlbum = (args) => { saved += 1; args.success({}); };
  const event = { currentTarget: { dataset: {} } };
  await page.saveResults(event);
  assert.equal(page.data.saving, false);
  assert.equal(page.data.results.length, 1);
  assert.equal(saved, 0);
  assert.ok(!calls.some((call) => call.deleted));
  assert.match(page.data.error, /权限未开启/);
  platform.showModal = (args) => args.success({ confirm: true });
  await page.saveResults(event);
  assert.equal(saved, 1);
  assert.equal(page.data.error, '');
});

test('editor save and share stay closed for every non-pass safety outcome', async () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT', 'REJECTED', 'REVIEW']) {
    const { page, platform, safety } = pageWith();
    const result = { ...page.data.active, path: `/blocked-${code}.png` };
    const message = ['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : `内容检测${code}`;
    safety.assertReady = () => { throw Object.assign(new Error(message), { code }); };
    let nativeCalls = 0;
    platform.getSetting = () => { nativeCalls += 1; };
    platform.showShareImageMenu = () => { nativeCalls += 1; };
    const event = { currentTarget: { dataset: { index: 0 } } };
    page.data.results = [result];
    await page.saveResults(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    else {
      assert.equal(page.data.results.length, 1, 'temporary moderation failures must preserve the generated result');
      assert.match(page.data.error, /重试/);
    }
    page.data.results = [result]; page.data.error = '';
    await page.shareResult(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    assert.equal(nativeCalls, 0);
  }
});
