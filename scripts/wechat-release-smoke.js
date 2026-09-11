const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('miniprogram-automator');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const output = path.resolve(__dirname, '../artifacts/release-check');
const endpoint = process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420';
let app;
const errors = [];

async function restore() {
  await app.evaluate(() => {
    const state = getApp().__releaseSmoke;
    for (const page of getCurrentPages()) {
      for (const key of ['_signal', '_importSignal', '_checkSignal']) {
        if (page[key]) page[key].aborted = true;
      }
    }
    if (state) {
      Object.assign(state.safety, state.originalSafety);
      Object.assign(state.history, state.originalHistory);
      wx.saveImageToPhotosAlbum = state.originalAlbum;
      wx.getSetting = state.originalSetting;
      delete getApp().__releaseSmoke;
    }
    const cloudState = getApp().__releaseCloud;
    if (cloudState) {
      Object.assign(wx.cloud, cloudState.original);
      delete getApp().__releaseCloud;
    }
  });
}

async function until(check, label) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out`);
}
async function inspect(result) {
  const encoded = await app.evaluate((file) => wx.getFileSystemManager().readFileSync(file, 'base64'), result.path);
  const bytes = Buffer.from(encoded, 'base64');
  const image = await loadImage(bytes);
  assert.deepEqual([image.width, image.height], [result.width, result.height]);
  assert.equal(bytes.length, result.size);
  const context = createCanvas(32, 32).getContext('2d');
  context.drawImage(image, 0, 0, 32, 32);
  const pixels = context.getImageData(0, 0, 32, 32).data;
  const colors = new Set();
  for (let i = 0; i < pixels.length; i += 4) colors.add(Array.from(pixels.slice(i, i + 4)).join(','));
  assert.ok(colors.size > 8, 'output must contain real image content');
  return { width: image.width, height: image.height, bytes: bytes.length, format: result.format };
}
async function generate(page, count) {
  await app.evaluate(() => { getCurrentPages().slice(-1)[0].process(); });
  await until(async () => !(await page.data('busy')), 'generation');
  const data = await page.data();
  assert.equal(data.results.length, count, data.error);
  const outputs = [];
  for (const result of data.results) outputs.push(await inspect(result));
  return outputs;
}
async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: endpoint });
  console.log('automation connected');
  await restore();
  // Keep local rendering tests isolated even when the app has a real cloud environment.
  await app.evaluate(() => {
    const state = getApp().__releaseCloud = {
      original: { callFunction: wx.cloud.callFunction, uploadFile: wx.cloud.uploadFile, deleteFile: wx.cloud.deleteFile },
      uploads: 0,
    };
    wx.cloud.callFunction = (options) => options.success({ result: { status: 'error', code: 'NOT_CONFIGURED' } });
    wx.cloud.uploadFile = () => { state.uploads += 1; throw new Error('Cloud uploads are forbidden in local regression'); };
    wx.cloud.deleteFile = () => { throw new Error('Cloud deletion is forbidden in local regression'); };
  });
  app.on('exception', (error) => errors.push(error));
  let page = await app.reLaunch('/pages/editor/index?demo=1');
  await until(async () => (await page.data('importStatus')) === 'failed' && !(await page.data('importing')), 'unconfigured safety gate');
  assert.match(await page.data('importError'), /尚未配置/);
  assert.equal((await page.data('images')).length, 0);
  console.log('unconfigured safety gate: verified with isolated cloud transport');
  // Only the automation process installs these substitutes. Nothing is added to production code.
  await app.evaluate(() => {
    const safety = require('utils/content-safety.js');
    const history = require('utils/history.js');
    const state = getApp().__releaseSmoke = {
      safety, history, imageChecks: 0, textChecks: 0, albumCalls: 0, historyCalls: 0,
      originalSafety: { ...safety }, originalHistory: { ...history },
      originalAlbum: wx.saveImageToPhotosAlbum, originalSetting: wx.getSetting,
    };
    safety.checkImages = async (images, options = {}) => {
      if (options.signal && options.signal.aborted) throw Object.assign(new Error('检测已取消'), { code: 'CANCELLED' });
      state.imageChecks += images.length;
      if (options.onProgress) options.onProgress({ completed: images.length, total: images.length, label: '自动化测试替身' });
    };
    safety.assertApproved = () => {};
    safety.checkText = async () => { state.textChecks += 1; };
    history.addHistory = async (results) => { state.historyCalls += 1; return results; };
    wx.getSetting = (options) => options.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (options) => { state.albumCalls += 1; options.success({}); };
  });
  const system = await app.systemInfo();
  const report = { testedAt: new Date().toISOString(), system, cloudReview: 'NOT VERIFIED: explicit test substitutes; no network upload or real album writes', tools: {}, workflows: {} };
  const home = await app.reLaunch('/pages/index/index');
  await until(async () => !!await home.$('.brand-logo'), 'home logo');
  const logo = await app.evaluate(() => new Promise((resolve, reject) => wx.getImageInfo({ src: '/images/logo.png', success: resolve, fail: reject })));
  assert.equal(logo.width, 256); assert.equal(logo.height, 256);
  assert.equal((await home.$$('.tool')).length, 8);
  await app.screenshot({ path: path.join(output, `home-${system.windowWidth}.png`) });
  for (const tool of ['compress', 'crop', 'resize', 'convert', 'watermark', 'collage', 'grid', 'pixelate']) {
    console.log(`${tool}: starting`);
    const start = await app.reLaunch('/pages/index/index');
    const button = await start.$(`.tool[data-tool="${tool}"]`);
    assert.ok(button, `${tool} entry exists`);
    await button.tap();
    await until(async () => (await app.currentPage()).path === 'pages/editor/index', `${tool} navigation`);
    page = await app.currentPage();
    assert.equal(await page.data('tool'), tool);
    await page.callMethod('useDemo');
    await until(async () => !(await page.data('importing')) && (await page.data('images')).length === 1, `${tool} source import`);
    if (tool === 'collage') { await page.callMethod('loadPaths', ['/images/sample.jpg'], true); await until(async () => (await page.data('images')).length === 2, 'collage sources'); }
    if (tool === 'resize') {
      await page.callMethod('updateOption', 'keepRatio', false);
      await page.callMethod('updateOption', 'width', 640);
      await page.callMethod('updateOption', 'height', 480);
    }
    if (tool === 'crop') await page.callMethod('setRatio', { currentTarget: { dataset: { index: 1 } } });
    if (tool === 'pixelate') await until(async () => await page.data('pixelPreviewReady'), 'pixel preview');
    report.tools[tool] = await generate(page, tool === 'grid' ? 9 : 1);
    if (tool === 'resize') assert.deepEqual([report.tools[tool][0].width, report.tools[tool][0].height], [640, 480]);
    if (tool === 'crop') assert.equal(report.tools[tool][0].width, report.tools[tool][0].height);
    await page.callMethod('saveResults', { currentTarget: { dataset: {} } });
    await until(async () => !(await page.data('saving')), 'simulated album save');
    assert.equal(await page.data('error'), '');
    console.log(`${tool}: verified`);
  }
  for (const mode of ['batch', 'variants']) {
    const start = await app.reLaunch('/pages/index/index');
    await (await start.$(`.workflow-tool[data-mode="${mode}"]`)).tap();
    await until(async () => (await app.currentPage()).path === 'pages/workflow/index', `${mode} navigation`);
    page = await app.currentPage();
    await page.callMethod('useDemo');
    await until(async () => !(await page.data('importing')) && (await page.data('images')).length === 1, 'workflow import');
    report.workflows[mode] = await generate(page, mode === 'batch' ? 1 : await page.data('selectedCount'));
    console.log(`${mode}: verified`);
  }
  report.substitutes = await app.evaluate(() => {
    const s = getApp().__releaseSmoke;
    return { imageChecks: s.imageChecks, textChecks: s.textChecks, albumCalls: s.albumCalls, historyCalls: s.historyCalls };
  });
  report.exceptions = errors;
  assert.equal(await app.evaluate(() => getApp().__releaseCloud.uploads), 0, 'local regression must not upload images');
  assert.equal(errors.length, 0, JSON.stringify(errors));
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try {
    await restore();
    await app.reLaunch('/pages/index/index');
  } catch (error) {
    console.error('Automation cleanup failed; recompile the mini program before manual testing:', error.message);
    process.exitCode = 1;
  } finally { app.disconnect(); }
});
