const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');
const crypto = require('node:crypto');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const directory = path.resolve(__dirname, `../artifacts/portrait-smoke${process.env.PORTRAIT_VIEWPORT ? '-' + process.env.PORTRAIT_VIEWPORT : ''}`);
fs.mkdirSync(directory, { recursive: true });
let mini; const errors = []; const report = { checks: [], outputs: [],
  limitations: 'WeChat simulator cannot infer. Automatic postprocessing uses alpha from real desktop ONNX inference; moderation, album, sharing menu and history writes are mocked and restored. No messages are sent.' };
const event = (dataset) => ({ currentTarget: { dataset } });
async function until(check, label, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error(`${label} timed out`);
}
const idle = (page) => until(async () => await page.data('ready') && !await page.data('busy') && !await page.data('saving') && !await page.data('sharing'), 'page idle');
async function screenshot(name) { await new Promise((resolve) => setTimeout(resolve, 250)); await mini.screenshot({ path: path.join(directory, `${name}.png`) }); }
async function exportImage(page, name, color) {
  await page.callMethod('setBackground', event({ color })); await page.callMethod('exportResult'); await idle(page);
  assert.equal(await page.data('error'), ''); const result = await page.data('result'); assert.ok(result);
  const data = Buffer.from(await mini.evaluate((file) => wx.getFileSystemManager().readFileSync(file, 'base64'), result.path), 'base64');
  assert.equal(data.subarray(1, 4).toString(), 'PNG'); assert.equal(data.length, result.size);
  const image = await loadImage(data); assert.deepEqual([image.width, image.height], [512, 512]);
  const ctx = createCanvas(image.width, image.height).getContext('2d'); ctx.drawImage(image, 0, 0);
  const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
  const rgba = (x, y) => Array.from(pixels.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
  if (color) {
    const rgb = color.slice(1).match(/../g).map((hex) => parseInt(hex, 16)); assert.deepEqual(rgba(20, 20), [...rgb, 255]);
    for (let i = 3; i < pixels.length; i += 4) assert.equal(pixels[i], 255);
  } else { assert.equal(rgba(20, 20)[3], 0); assert.ok(rgba(240, 140)[3] > 250); }
  fs.writeFileSync(path.join(directory, `${name}.png`), data); report.outputs.push({ name, width: image.width, height: image.height, bytes: data.length, background: color || 'transparent' });
  return result;
}
async function touch(page, points, movement) {
  const canvas = await page.$('#portraitCanvas'); const offset = await canvas.offset();
  const scroll = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._scrollTop || 0);
  const convert = (p, identifier) => ({ identifier, clientX: offset.left + p.x, clientY: offset.top + p.y,
    pageX: offset.left + p.x, pageY: offset.top + p.y + scroll });
  await canvas.touchstart({ touches: points.map(convert) });
  if (movement) await canvas.touchmove({ touches: movement.map(convert) });
  await canvas.touchend({ touches: [] }); await page.waitFor(100);
}
async function run() {
  const bytes = fs.readFileSync(path.resolve(__dirname, '../artifacts/portrait-model/demo-alpha.bin'));
  const alpha = Array.from(new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4));
  mini = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  mini.on('exception', (error) => errors.push(error)); report.system = await mini.systemInfo(); report.testedAt = new Date().toISOString();
  await mini.reLaunch('/pages/index/index');
  await mini.evaluate((alpha) => {
    const history = require('utils/history.js'); const inference = require('utils/portrait-inference.js');
    const state = getApp().__portraitSmoke = { history, inference, historyAdd: history.addHistory,
      run: inference.PortraitInference.prototype.run, alpha, originals: {}, albumCalls: 0, shares: [], network: 0, outcome: 'ok' };
    for (const name of ['getDeviceInfo', 'getSetting', 'saveImageToPhotosAlbum', 'showShareImageMenu', 'canIUse', 'request', 'uploadFile', 'showModal']) state.originals[name] = wx[name];
    history.addHistory = async (images) => images;
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (args) => { state.albumCalls++; args.success({}); };
    wx.showShareImageMenu = (args) => { state.shares.push(args.path); state.outcome === 'ok' ? args.success({}) : args.fail({ errMsg: 'showShareImageMenu:fail ' + state.outcome }); };
    wx.showModal = (args) => args.success({ confirm: true });
    wx.request = wx.uploadFile = () => { state.network++; throw new Error('Portrait processing must remain local'); };
  }, alpha);
  const home = await mini.currentPage(); await until(async () => !!await home.$('.portrait-entrance'), 'portrait entrance');
  await (await home.$('.portrait-entrance')).tap();
  await until(async () => (await mini.currentPage()).path === 'pages/portrait/index', 'portrait route');
  let page = await mini.currentPage(); await idle(page); await screenshot('01-import');
  assert.equal(await page.data('supported'), false); await page.callMethod('useDemo'); await idle(page);
  await page.callMethod('autoCutout'); await idle(page); assert.equal(await page.data('hasMask'), false);
  assert.match(await page.data('error'), /手机微信/); await screenshot('02-simulator-unsupported');
  const modelData = await mini.evaluate(async () => {
    const file = await require('utils/portrait-inference.js').prepareModelFile(wx);
    return wx.getFileSystemManager().readFileSync(file, 'base64');
  });
  const modelBytes = Buffer.from(modelData, 'base64'); assert.equal(modelBytes.length, 462352);
  assert.equal(crypto.createHash('sha256').update(modelBytes).digest('hex'), '3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad');
  report.checks.push('home route, package model restored locally with exact SHA256, unsupported simulator keeps original and does not generate a mask');
  await page.callMethod('manualCutout'); assert.equal(await page.data('maskOrigin'), 'manual');

  // Only the test session installs this substitute; the alpha came from actual desktop model inference.
  await mini.evaluate(() => {
    const state = getApp().__portraitSmoke;
    wx.getDeviceInfo = () => ({ ...state.originals.getDeviceInfo(), platform: 'ios' });
    wx.canIUse = (name) => name === 'createInferenceSession' || name === 'showShareImageMenu' || state.originals.canIUse(name);
    state.inference.PortraitInference.prototype.run = async function() { return { alpha: new Float32Array(state.alpha), loadMs: 0, inferenceMs: 0 }; };
  });
  page = await mini.reLaunch('/pages/portrait/index?demo=1'); await idle(page);
  await page.callMethod('autoCutout'); await idle(page); assert.equal(await page.data('maskOrigin'), 'auto'); assert.equal(await page.data('error'), '');
  await page.callMethod('setBackground', event({ color: '#438edb' })); await screenshot('03-offline-alpha-blue');
  await mini.callWxMethod('pageScrollTo', { scrollTop: 0, duration: 0 }); await page.waitFor(150);
  await touch(page, [{ x: 130, y: 170 }, { x: 190, y: 170 }], [{ x: 100, y: 170 }, { x: 220, y: 170 }]);
  assert.equal(await page.data('zoom'), 200);
  const x = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view.x);
  await touch(page, [{ x: 160, y: 170 }], [{ x: 180, y: 180 }]);
  assert.equal(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view.x), x + 20); await page.callMethod('fitView');
  await page.callMethod('toggleCompare'); assert.equal(await page.data('comparing'), true);
  await page.callMethod('setTool', event({ tool: 'erase' })); assert.equal(await page.data('comparing'), false);
  const view = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._view);
  const point = { x: view.x + 240 * view.scale, y: view.y + 140 * view.scale };
  await touch(page, [point]);
  const edited = await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.mask[140 * 512 + 240]); assert.equal(edited, 0);
  await page.callMethod('undo'); assert.ok(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.mask[140 * 512 + 240]) > 250);
  await page.callMethod('redo'); assert.equal(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.mask[140 * 512 + 240]), 0);
  await page.callMethod('setTool', event({ tool: 'restore' })); await touch(page, [point]);
  assert.ok(await mini.evaluate(() => getCurrentPages().slice(-1)[0]._editor.mask[140 * 512 + 240]) > 250);
  report.checks.push('desktop alpha drives actual automatic postprocessing, comparison, native pinch/pan/erase/restore, undo/redo');
  const transparent = await exportImage(page, '04-transparent-export', ''); await screenshot('05-result');
  await page.callMethod('shareResult'); await idle(page); assert.equal(await mini.evaluate(() => getApp().__portraitSmoke.albumCalls), 0);
  await page.callMethod('saveResult'); await idle(page); await page.callMethod('shareResult'); await idle(page);
  for (const outcome of ['cancel', 'unavailable']) {
    await mini.evaluate((value) => { getApp().__portraitSmoke.outcome = value; }, outcome);
    await page.callMethod('shareResult'); await idle(page); assert.equal((await page.data('result')).path, transparent.path);
  }
  await mini.evaluate(() => { getApp().__portraitSmoke.outcome = 'ok'; });
  await exportImage(page, '06-white-export', '#ffffff'); await exportImage(page, '07-blue-export', '#438edb'); await exportImage(page, '08-red-export', '#d9363e');
  report.checks.push('actual transparent/white/blue/red PNG bytes and pixel values, share before/after album save, share cancellation/failure retains export');
  await page.callMethod('setBackground', event({ color: '' })); assert.ok(!await page.data('result'));
  assert.equal(await mini.evaluate(() => getApp().__portraitSmoke.network), 0); assert.deepEqual(errors, []);
  report.checks.push('background edits invalidate stale exports; zero network calls and uncaught exceptions');
  fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
}
async function cleanup() {
  if (!mini) return;
  try {
    await mini.reLaunch('/pages/index/index');
    await mini.evaluate(() => {
      const state = getApp().__portraitSmoke; if (!state) return;
      state.history.addHistory = state.historyAdd; state.inference.PortraitInference.prototype.run = state.run;
      for (const [key, value] of Object.entries(state.originals)) wx[key] = value;
      delete getApp().__portraitSmoke;
    });
  } finally { await mini.disconnect(); }
}
run().catch((error) => { console.error(error); process.exitCode = 1; }).finally(cleanup);
