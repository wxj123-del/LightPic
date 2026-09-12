const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');
const { loadImage, createCanvas } = require('@napi-rs/canvas');

const directory = path.resolve(__dirname, '../artifacts/beads-smoke');
fs.mkdirSync(directory, { recursive: true });
let mini; const errors = []; const report = { files: [], checks: [], moderation: 'Simulated; no real WeChat moderation calls.' };
const event = (dataset, value) => ({ currentTarget: { dataset }, detail: { value } });
async function until(check, label, timeout = 60000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error(`${label} timed out`);
}
async function ready(page) {
  await until(async () => await page.data('canvasReady') && !await page.data('importing'), 'canvas and source');
}
async function screenshot(name) {
  await new Promise((resolve) => setTimeout(resolve, 250));
  await mini.screenshot({ path: path.join(directory, name + '.png') });
}
async function readOutput(result, prefix) {
  const base64 = await mini.evaluate((file) => wx.getFileSystemManager().readFileSync(file, 'base64'), result.path);
  const buffer = Buffer.from(base64, 'base64'); const image = await loadImage(buffer);
  assert.equal(buffer.subarray(1, 4).toString(), 'PNG'); assert.equal(buffer.length, result.size);
  assert.deepEqual([image.width, image.height], [result.width, result.height]);
  assert.ok(image.width <= 4096 && image.height <= 4096 && image.width * image.height <= 12000000);
  const ctx = createCanvas(image.width, image.height).getContext('2d'); ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
  let nonWhite = 0;
  for (let index = 0; index < pixels.length; index += 124) if (pixels[index] < 230 || pixels[index + 1] < 230 || pixels[index + 2] < 230) nonWhite++;
  assert.ok(nonWhite > 20, 'each PNG must contain visible drawing or a material list');
  const filename = `${prefix}-${result.id}.png`; fs.writeFileSync(path.join(directory, filename), buffer);
  report.files.push({ filename, label: result.label, width: image.width, height: image.height, bytes: buffer.length, nonWhite });
}
async function exportAndInspect(page, prefix, count) {
  await page.callMethod('exportPattern');
  await until(async () => !await page.data('working'), prefix + ' export');
  assert.equal(await page.data('error'), '');
  const results = await page.data('results'); assert.equal(results.length, count);
  for (const item of results) await readOutput(item, prefix);
  return results;
}
async function touchCell(page, column, row, movedColumn) {
  await mini.callWxMethod('pageScrollTo', { scrollTop: 0, duration: 0 });
  await page.waitFor(150);
  const canvas = await page.$('#beadCanvas'); const offset = await canvas.offset();
  const view = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view);
  const scrollTop = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._scrollTop || 0);
  const touch = (col) => ({ identifier: 1, pageX: offset.left + view.x + (col + 0.5) * view.cell,
    pageY: offset.top + view.y + (row + 0.5) * view.cell + scrollTop,
    clientX: offset.left + view.x + (col + 0.5) * view.cell, clientY: offset.top + view.y + (row + 0.5) * view.cell });
  const start = touch(column); await canvas.touchstart({ touches: [start], changedTouches: [start] });
  if (movedColumn !== undefined) await canvas.touchmove({ touches: [touch(movedColumn)] });
  await canvas.touchend({ touches: [], changedTouches: [touch(movedColumn === undefined ? column : movedColumn)] });
  await page.waitFor(150);
}
async function pinchAndPan(page) {
  const canvas = await page.$('#beadCanvas'); const offset = await canvas.offset();
  const size = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._viewport);
  const scroll = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._scrollTop || 0);
  const point = (dx, identifier) => ({ identifier, clientX: offset.left + size.width / 2 + dx,
    clientY: offset.top + size.height / 2, pageX: offset.left + size.width / 2 + dx, pageY: offset.top + size.height / 2 + scroll });
  await canvas.touchstart({ touches: [point(-30, 1), point(30, 2)] });
  await canvas.touchmove({ touches: [point(-60, 1), point(60, 2)] });
  await canvas.touchend({ touches: [] }); await page.waitFor(150);
  assert.equal(await page.data('zoom'), 200);
  const x = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view.x);
  await canvas.touchstart({ touches: [point(0, 1)] });
  await canvas.touchmove({ touches: [point(15, 1)] });
  await canvas.touchend({ touches: [] }); await page.waitFor(150);
  assert.equal(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view.x), x + 15);
  await page.callMethod('fitView');
}
async function run() {
  mini = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  mini.on('exception', (error) => errors.push(error));
  await mini.reLaunch('/pages/index/index');
  await mini.evaluate(() => {
    const history = require('utils/history.js');
    const state = getApp().__beadSmoke = { history, originalHistory: history.addHistory,
      savedDraft: wx.getStorageSync('lightpic.bead-draft.v1'), originals: {}, albumCalls: 0, shares: [], network: 0, shareOutcome: 'ok' };
    for (const name of ['getSetting', 'saveImageToPhotosAlbum', 'showShareImageMenu', 'canIUse', 'request', 'uploadFile', 'showModal']) state.originals[name] = wx[name];
    history.addHistory = async (results) => results;
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (args) => { state.albumCalls++; args.success({}); };
    wx.showShareImageMenu = (args) => { state.shares.push(args.path); state.shareOutcome === 'ok' ? args.success({}) : args.fail({ errMsg: 'showShareImageMenu:fail ' + state.shareOutcome }); };
    wx.canIUse = (name) => name === 'showShareImageMenu' || state.originals.canIUse(name);
    wx.showModal = (args) => args.success({ confirm: true });
    wx.request = wx.uploadFile = () => { state.network++; throw new Error('beads must remain local'); };
  });
  report.system = await mini.systemInfo(); report.testedAt = new Date().toISOString();
  let home = await mini.currentPage();
  await until(async () => !!await home.$('.workflow-tool'), 'home tools render');
  const entrance = await home.$('.workflow-tool');
  assert.ok(entrance, 'home needs a dedicated beads entrance'); assert.match(await entrance.text(), /拼豆图纸/); await entrance.tap();
  await until(async () => (await mini.currentPage()).path === 'pages/beads/index', 'home navigation');
  let page = await mini.currentPage();
  await ready(page); await page.callMethod('useDemo'); await ready(page); await screenshot('01-import');
  await (await page.$('.generate-button')).tap();
  await until(async () => await page.data('hasPattern') && !await page.data('working'), 'generate');
  assert.equal(await page.data('error'), ''); assert.equal(await page.data('total'), 64 * 43);
  assert.ok(await page.data('colorCount') <= 24); await screenshot('02-editor');
  report.checks.push('home entrance, source import, 64x43 generation, color limit');
  await pinchAndPan(page); report.checks.push('native two-finger zoom and one-finger pan preserve the grid');
  if (process.env.DEBUG_BEADS) await mini.evaluate(() => {
    const page = getCurrentPages().slice(-1)[0]; getApp().__beadSmoke.touches = [];
    for (const key of ['touchStart', 'touchMove', 'touchEnd']) {
      const original = page[key];
      page[key] = function(e) {
        getApp().__beadSmoke.touches.push({ key, tool: this.data.tool, selected: this.data.selectedId, view: { ...this._view }, target: e.currentTarget,
          points: e.touches, locked: this.locked() });
        return original.call(this, e);
      };
    }
  });

  await page.callMethod('setTool', event({ tool: 'erase' }));
  await touchCell(page, 0, 0, 3); assert.equal(await page.data('total'), 64 * 43 - 4);
  await page.callMethod('undo'); assert.equal(await page.data('total'), 64 * 43);
  await page.callMethod('redo'); assert.equal(await page.data('total'), 64 * 43 - 4);
  await page.callMethod('undo');
  await page.callMethod('setTool', event({ tool: 'paint' })); await page.callMethod('selectColor', event({ id: 150 }));
  await touchCell(page, 0, 0);
  if (process.env.DEBUG_BEADS) console.log(JSON.stringify(await mini.evaluate(() => ({ touches: getApp().__beadSmoke.touches, cells: getCurrentPages().slice(-1)[0]._editor.pattern.cells.slice(0, 70) })), null, 2));
  assert.equal(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.pattern.cells[0]), 150);
  await page.callMethod('setTool', event({ tool: 'pick' })); await touchCell(page, 0, 0);
  assert.equal(await page.data('selectedCode'), 'F14');
  await page.callMethod('beginReplace'); await page.callMethod('selectColor', event({ id: 0 })); await page.callMethod('replaceColor');
  assert.ok(!(await page.data('used')).some((item) => item.code === 'F14'));
  await page.callMethod('undo');
  for (let i = 0; i < 6; i++) await page.callMethod('zoomView', event({ factor: 1.333333 }));
  assert.ok(await page.data('zoom') > 400);
  await screenshot('03-labels');
  await page.callMethod('selectColor', event({ id: (await page.data('used'))[0].id }));
  await page.callMethod('setTool', event({ tool: 'highlight' })); await screenshot('04-highlight');
  await page.callMethod('fitView'); await page.callMethod('setTool', event({ tool: 'move' }));
  await page.callMethod('persistDraft');
  const cells = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.pattern.cells);
  page = await mini.reLaunch('/pages/beads/index'); await ready(page);
  assert.equal(await page.data('hasDraft'), true); await page.callMethod('restoreDraft');
  assert.deepEqual(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.pattern.cells), cells);
  report.checks.push('native touch erase/paint, eyedropper, replace, undo/redo, zoom/highlight, real draft storage and restore');

  const results = await exportAndInspect(page, 'sample', 2);
  await screenshot('05-results'); await page.callMethod('shareResult', event({ index: 1 }));
  assert.equal(await mini.evaluate(() => getApp().__beadSmoke.albumCalls), 0);
  await page.callMethod('saveResults', event({}));
  await page.callMethod('shareResult', event({ index: 0 }));
  await mini.evaluate(() => { getApp().__beadSmoke.shareOutcome = 'cancel'; });
  await page.callMethod('shareResult', event({ index: 0 })); assert.equal((await page.data('results')).length, 2);
  await mini.evaluate(() => { getApp().__beadSmoke.shareOutcome = 'unavailable'; });
  await page.callMethod('shareResult', event({ index: 0 })); assert.ok(await page.data('error'));
  await mini.evaluate(() => { getApp().__beadSmoke.shareOutcome = 'ok'; });
  report.checks.push('share before/after album save, share cancellation/failure retains results (system menus and album writes mocked)');
  await page.callMethod('undo'); // Restore creates a new undo history, so edit once to invalidate.
  await page.callMethod('setTool', event({ tool: 'erase' }));
  await mini.callWxMethod('pageScrollTo', { scrollTop: 0, duration: 0 }); await page.waitFor(100);
  await touchCell(page, 0, 0); assert.equal((await page.data('results')).length, 0);
  report.checks.push('edits invalidate stale exports; unlink is best-effort because WeChat owns the read-only temporary cache');

  await page.callMethod('useDemo');
  await ready(page);
  for (const [key, value] of Object.entries({ keepRatio: false, width: 78, height: 96, palette: 1 })) await page.callMethod('changeConfig', event({ key }, value));
  await page.callMethod('generate'); await until(async () => !await page.data('working'), '78x96 generation');
  assert.equal(await page.data('error'), ''); assert.equal(await page.data('total'), 78 * 96);
  await exportAndInspect(page, 'tiles-78x96', 8);
  report.checks.push('78x96 MARD 291 chart, six complete non-overlapping 40-cell tiles and bill');
  for (const [key, value] of Object.entries({ width: 160, height: 160, maxColors: 2 })) await page.callMethod('changeConfig', event({ key }, value));
  await page.callMethod('generate'); await until(async () => !await page.data('working'), '160x160 generation');
  assert.equal(await page.data('error'), ''); assert.equal(await page.data('total'), 25600); assert.ok(await page.data('colorCount') <= 2);
  await page.callMethod('toggleTiles', event({}, false)); await exportAndInspect(page, 'max-160x160', 2);
  report.checks.push('maximum 160x160 generation and bounded PNG export, strict two-color limit');
  assert.equal(await mini.evaluate(() => getApp().__beadSmoke.network), 0); assert.equal(errors.length, 0);
  report.checks.push('no network access or uncaught mini-program exceptions');
  fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ checks: report.checks, outputs: report.files.length, system: report.system.model }, null, 2));
}
async function cleanup() {
  if (!mini) return;
  try {
    await mini.reLaunch('/pages/index/index');
    await mini.evaluate(() => {
      const state = getApp().__beadSmoke; if (!state) return;
      state.history.addHistory = state.originalHistory;
      for (const [key, value] of Object.entries(state.originals)) wx[key] = value;
      if (state.savedDraft) wx.setStorageSync('lightpic.bead-draft.v1', state.savedDraft);
      else wx.removeStorageSync('lightpic.bead-draft.v1');
      delete getApp().__beadSmoke;
    });
  } finally { await mini.disconnect(); }
}
run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(cleanup);
