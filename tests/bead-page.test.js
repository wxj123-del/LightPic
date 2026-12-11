const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const loadMedia = require('./helpers/media-access');

function setup(overrides = {}) {
  let definition; const removed = []; const drafts = []; const persisted = [];
  const wx = {
    getFileSystemManager: () => ({ unlink: ({ filePath }) => removed.push(filePath) }),
    showToast() {}, pageScrollTo() {},
    showModal: (args) => args.success({ confirm: true }),
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
    saveImageToPhotosAlbum: (args) => args.success({}),
  };
  const safety = { checkImages: async () => {}, assertReady() {} };
  const outputs = [];
  const engine = Object.assign({
    getImageInfo: async (path) => ({ path, width: 4, height: 2, size: 1000 }),
    sampleImagePixels: async () => new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 0]),
    renderCanvasImage: async (canvas, sheet) => {
      const output = { path: `/result-${outputs.length}.png`, width: sheet.width, height: sheet.height, size: 1000, format: 'png' };
      outputs.push(output); return output;
    },
  }, overrides);
  const pagePath = path.resolve(__dirname, '../miniprogram/pages/beads/index.js');
  vm.runInNewContext(fs.readFileSync(pagePath, 'utf8'), {
    Page: (value) => { definition = value; }, wx, setTimeout, clearTimeout,
    require(name) {
      if (name.includes('image-engine')) return engine;
      if (name.includes('bead-draft')) return { readDraft: () => null, saveDraft: (pattern, config) => drafts.push(structuredClone({ pattern, config })) };
      if (name.includes('image-safety')) return safety;
      if (name.includes('media-access')) return loadMedia(wx);
      if (name.endsWith('/history')) return { addHistory: async (items) => { persisted.push(items); return items; } };
      return require(path.resolve(path.dirname(pagePath), name));
    },
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = (values, callback) => { Object.assign(page.data, values); if (callback) callback(); };
  page.onLoad(); page._resolveCanvas({}); page._pixelRatio = 1; page.data.canvasReady = true;
  const pattern = { width: 2, height: 2, palette: 'mard221', cells: [1, 1, 2, -1] };
  const install = () => page.installPattern(pattern, { ...page.data.config, width: 2, height: 2 });
  return { page, wx, safety, engine, outputs, removed, drafts, persisted, install };
}
const event = (dataset, value) => ({ currentTarget: { dataset }, detail: { value } });

test('cloud-approved bead patterns and outputs write drafts and processing history', async () => {
  const f = setup();
  f.install();
  assert.equal(f.drafts.length, 1);
  await f.page.exportPattern();
  assert.ok(f.page.data.results.length);
  assert.equal(f.persisted.length, 1);
  f.page.onUnload();
  assert.ok(f.drafts.length >= 1);
});

test('draft restore does not need a source; paint, replace, undo and export share one grid', async () => {
  const { page, install, drafts } = setup(); install();
  assert.equal(page.data.source, null); assert.equal(page.data.total, 3); assert.equal(drafts.length, 1);
  page._view = { x: 10, y: 10, cell: 20 }; page.setTool(event({ tool: 'erase' }));
  page.touchStart({ touches: [{ x: 15, y: 15 }] }); page.touchEnd();
  assert.equal(page.data.total, 2); assert.equal(page.data.empty, 2);
  page.undo(); assert.equal(page.data.total, 3);
  page.selectColor(event({ id: 1 })); page.beginReplace(); page.selectColor(event({ id: 2 })); page.replaceColor();
  assert.equal(page.data.colorCount, 1); assert.equal(page.data.used[0].count, 3);
  await page.exportPattern(); assert.equal(page.data.results.length, 2);
  page.onUnload();
});

test('pending generation settings preserve the current chart until confirmation; cancel keeps results', async () => {
  const { page, install, wx } = setup(); install();
  page.data.source = { path: '/source.png', width: 4, height: 2, size: 1000 };
  await page.exportPattern(); const paths = page.data.results.map((item) => item.path);
  page.changeConfig(event({ key: 'width' }, '8'));
  assert.equal(page.data.config.width, 8); assert.equal(page.data.config.height, 4);
  assert.equal(page.data.width, 2); assert.equal(page.data.configDirty, true);
  wx.showModal = (args) => args.success({ confirm: false });
  await page.generate(); assert.equal(page.data.width, 2); assert.equal(page.data.working, false);
  assert.deepEqual(page.data.results.map((item) => item.path), paths); page.onUnload();
});

test('failed imports keep prior source and draft; background imports are cancelled on unload', async () => {
  let resolve; const { page, install } = setup({ getImageInfo: () => new Promise((done) => { resolve = done; }) });
  install(); page.data.source = { path: '/before.png' };
  const pending = page.loadPath('/later.png'); assert.equal(page.locked(), true);
  page.onUnload(); resolve({ path: '/later.png', width: 1, height: 1, size: 100 }); await pending;
  assert.equal(page.data.source.path, '/before.png');
});

test('editing invalidates generated files, including redo and brush strokes', async () => {
  const { page, install, removed } = setup(); install(); await page.exportPattern();
  const paths = page.data.results.map((item) => item.path);
  page._view = { x: 10, y: 10, cell: 20 }; page.setTool(event({ tool: 'erase' }));
  page.touchStart({ touches: [{ x: 15, y: 15 }] }); page.touchEnd();
  assert.equal(page.data.results.length, 0); assert.deepEqual(removed, Array.from(paths));
  assert.equal(page.data.canUndo, true); page.onUnload();
});

test('failed and cancelled exports remove unfinished files while retaining the previous results', async () => {
  const { page, engine, install, removed } = setup(); install(); await page.exportPattern();
  const old = page.data.results; let calls = 0;
  engine.renderCanvasImage = async () => { if (calls++) throw new Error('设备导出失败'); return { path: '/unfinished.png' }; };
  await page.exportPattern(); assert.equal(page.data.results, old); assert.ok(removed.includes('/unfinished.png'));
  assert.match(page.data.error, /导出失败/); assert.equal(page.data.working, false); page.onUnload();
});

test('output checks must finish before sharing or recording; rejection cleans all new files', async () => {
  const { page, install, safety, outputs, removed, persisted } = setup(); install();
  safety.checkImages = async () => { throw new Error('文件检查失败'); };
  await page.exportPattern(); assert.equal(page.data.results.length, 0); assert.equal(persisted.length, 0);
  assert.deepEqual(removed, outputs.map((item) => item.path)); page.onUnload();
});

test('share opens the selected result without album authorization and defers cleanup while the menu is active', async () => {
  const { page, wx, install, removed } = setup(); install(); await page.exportPattern();
  wx.getSetting = () => { throw new Error('sharing must not request album permission'); };
  let menu; wx.showShareImageMenu = (options) => { menu = options; };
  const output = page.data.results[1]; const sharing = page.shareResult(event({ index: 1 }));
  await new Promise(setImmediate);
  assert.equal(menu.path, output.path); assert.equal(page.locked(), true);
  page.onUnload(); assert.equal(removed.length, 0); menu.success({}); await sharing;
  assert.deepEqual(removed, Array.from(page.data.results, (item) => item.path));
});

test('cancelled or failed sharing preserves the result and restores editing controls', async () => {
  const { page, wx, install, removed } = setup(); install(); await page.exportPattern();
  for (const message of ['showShareImageMenu:fail cancel', 'showShareImageMenu:fail unavailable']) {
    wx.showShareImageMenu = (args) => args.fail({ errMsg: message });
    await page.shareResult(event({ index: 0 })); assert.equal(page.data.sharing, false);
    assert.equal(page.data.results.length, 2); assert.equal(removed.length, 0);
  }
  page.onUnload();
});

test('bead exports cannot reach album or image sharing without a pass verdict', async () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT', 'REJECTED', 'REVIEW']) {
    const { page, wx, safety, install } = setup(); install(); await page.exportPattern();
    const message = ['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : `内容检测${code}`;
    safety.assertReady = () => { throw Object.assign(new Error(message), { code }); };
    let nativeCalls = 0;
    wx.getSetting = () => { nativeCalls += 1; };
    wx.showShareImageMenu = () => { nativeCalls += 1; };
    const event = { currentTarget: { dataset: { index: 0 } } };
    await page.saveResults(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    page.data.error = '';
    await page.shareResult(event);
    if (['REJECTED', 'REVIEW'].includes(code)) assert.equal(page.data.error, '内容含违规信息');
    assert.equal(nativeCalls, 0);
    page.onUnload();
  }
});

test('stroke interpolation fills crossed cells and a cancelled touch commits exactly one undo step', () => {
  const { page } = setup();
  page.installPattern({ width: 10, height: 1, palette: 'mard221', cells: Array(10).fill(0) }, { ...page.data.config, width: 10, height: 1 });
  page._view = { x: 0, y: 0, cell: 20 }; page.setTool(event({ tool: 'erase' }));
  page.touchStart({ touches: [{ x: 10, y: 10 }] }); page.touchMove({ touches: [{ x: 190, y: 10 }] }); page.touchEnd();
  assert.equal(page.data.total, 0); assert.equal(page._editor.undoStack.length, 1);
  page.undo(); assert.equal(page.data.total, 10); page.onUnload();
});

test('native touch page coordinates map to the canvas after page scrolling', () => {
  const { page, install } = setup(); install();
  page._view = { x: 10, y: 10, cell: 20 }; page.setTool(event({ tool: 'erase' }));
  page.onPageScroll({ scrollTop: 80 });
  page.touchStart({ currentTarget: { offsetLeft: 16, offsetTop: 100 }, touches: [{ pageX: 31, pageY: 115, clientX: 31, clientY: 35 }] });
  page.touchEnd(); assert.equal(page.data.total, 2);
  page.touchStart({ currentTarget: { offsetLeft: 16, offsetTop: 100 }, touches: [{ clientX: 51, clientY: 35 }] });
  page.touchEnd(); assert.equal(page.data.total, 1); page.onUnload();
});

test('an open whole-color replacement keeps its count current after undo', () => {
  const { page, install } = setup(); install();
  page._editor.paint(2, 1); page._editor.commit(); page.edited();
  page.selectColor(event({ id: 1 })); page.beginReplace(); assert.equal(page.data.replaceCount, 3);
  page.undo(); assert.equal(page.data.replaceCount, 2); page.onUnload();
});

test('pinch zoom and pan preserve cells, with zoom and panning bounded to the viewport', () => {
  const { page, install } = setup(); install();
  const before = page._editor.pattern.cells.slice();
  page._viewport = { width: 320, height: 300 }; page._baseCell = 20; page._view = { x: 100, y: 100, cell: 20 };
  page.touchStart({ touches: [{ x: 120, y: 120 }, { x: 160, y: 120 }] });
  page.touchMove({ touches: [{ x: 100, y: 120 }, { x: 180, y: 120 }] });
  page.touchEnd(); assert.equal(page.data.zoom, 200); assert.equal(page._view.cell, 40);
  page.scaleView(100, 160, 150); assert.equal(page._view.cell, 48);
  page.scaleView(0.01, 160, 150); assert.equal(page._view.cell, 20);
  page.touchStart({ touches: [{ x: 120, y: 120 }] }); page.touchMove({ touches: [{ x: 9999, y: 9999 }] }); page.touchEnd();
  assert.ok(page._view.x <= 296 && page._view.y <= 276);
  assert.deepEqual(page._editor.pattern.cells, before); assert.equal(page.data.canUndo, false); page.onUnload();
});
