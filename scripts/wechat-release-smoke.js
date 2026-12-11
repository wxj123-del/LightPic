const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');
const { findTool } = require('./helpers/home-tools');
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
      Object.assign(state.imageCheck, state.originalCheck);
      Object.assign(state.history, state.originalHistory);
      wx.saveImageToPhotosAlbum = state.originalAlbum;
      wx.getSetting = state.originalSetting;
      delete getApp().__releaseSmoke;
    }
    const cloudState = getApp().__releaseCloud;
    if (cloudState) {
      Object.assign(wx.cloud, cloudState.original);
      Object.assign(wx, cloudState.network);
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
  console.log('previous substitutes restored');
  // Moderation is simulated; image rendering must still remain local.
  await app.evaluate(() => {
    const state = getApp().__releaseCloud = {
      original: {}, network: {}, calls: [],
    };
    for (const method of ['init', 'callFunction', 'uploadFile', 'downloadFile', 'deleteFile']) {
      state.original[method] = wx.cloud[method];
      wx.cloud[method] = () => { state.calls.push(`cloud.${method}`); throw new Error('Unexpected cloud call'); };
    }
    for (const method of ['request', 'uploadFile', 'downloadFile', 'connectSocket']) {
      state.network[method] = wx[method];
      wx[method] = () => { state.calls.push(method); throw new Error('Unexpected network call'); };
    }
  });
  app.on('exception', (error) => errors.push(error));
  console.log('network guard installed; importing demo');
  let page = await app.reLaunch('/pages/editor/index?demo=1');
  await until(async () => !(await page.data('importing')), 'local image import');
  assert.equal(await page.data('importError'), '');
  assert.equal((await page.data('images')).length, 1);
  const safetyConfig = require('../miniprogram/config/content-safety');
  assert.ok(safetyConfig.backend === 'server' || safetyConfig.env, 'a server backend or cloud environment must be selected');
  console.log('image import: real file validation with simulated content moderation');
  // Only the automation process installs these substitutes. Nothing is added to production code.
  await app.evaluate(() => {
    const imageCheck = require('utils/local-image-check.js');
    const history = require('utils/history.js');
    const state = getApp().__releaseSmoke = {
      imageCheck, history, imageChecks: 0, textChecks: 0, albumCalls: 0, historyCalls: 0,
      originalCheck: { ...imageCheck }, originalHistory: { ...history },
      originalAlbum: wx.saveImageToPhotosAlbum, originalSetting: wx.getSetting,
    };
    imageCheck.checkImages = async (images, options = {}) => {
      state.imageChecks += images.length;
      return state.originalCheck.checkImages(images, options);
    };
    imageCheck.checkText = async (...args) => { state.textChecks += 1; return state.originalCheck.checkText(...args); };
    history.addHistory = async (results) => { state.historyCalls += 1; return results; };
    wx.getSetting = (options) => options.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (options) => { state.albumCalls += 1; options.success({}); };
  });
  const system = await app.systemInfo();
  const report = { testedAt: new Date().toISOString(), system, validation: 'Real local file checks and Canvas export. Content moderation, album writes and history persistence are simulated. This is not evidence of real WeChat moderation.', tools: {}, workflows: {} };
  const home = await app.reLaunch('/pages/index/index');
  await until(async () => !!await home.$('.brand-logo'), 'home logo');
  const logo = await app.evaluate(() => new Promise((resolve, reject) => wx.getImageInfo({ src: '/images/logo.png', success: resolve, fail: reject })));
  assert.equal(logo.width, 256); assert.equal(logo.height, 256);
  assert.equal((await home.$$('.tool')).length, 8);
  assert.equal((await home.$$('.group-tab')).length, 5);
  await app.screenshot({ path: path.join(output, `home-${system.windowWidth}.png`) });
  for (const tool of ['compress', 'crop', 'resize', 'convert', 'watermark', 'collage', 'grid', 'pixelate','adjust','redact','border','round','photo']) {
    console.log(`${tool}: starting`);
    const start = await app.reLaunch('/pages/index/index');
    const button = await findTool(start, tool);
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
    if (['crop','redact','photo'].includes(tool)) await until(async()=>!!await page.data('options.crop'), 'selection rectangle');
    if(tool==='adjust'){await page.callMethod('updateOption','brightness',20);await page.callMethod('updateOption','filter','sepia');}
    if(tool==='redact'){await page.callMethod('updateOption','redactMode','solid');await page.callMethod('updateOption','color','#202522');}
    if(tool==='border'){await page.callMethod('updateOption','borderRatio','square');await page.callMethod('updateOption','borderPadding',12);}
    if(tool==='round')await page.callMethod('updateOption','roundShape','circle');
    if(tool==='photo')await page.callMethod('setPhotoSpec',{detail:{value:1}});
    if(['adjust','redact','border','round'].includes(tool))await until(async()=>{const d=await page.data();if(d.pixelPreviewError)throw new Error(d.pixelPreviewError);return d.pixelPreviewReady;},'tool live preview');
    if(['adjust','redact','border','round','photo'].includes(tool))await app.screenshot({path:path.join(output,`${tool}-settings-${system.windowWidth}.png`)});
    if (tool === 'pixelate') await until(async () => await page.data('pixelPreviewReady'), 'pixel preview');
    report.tools[tool] = await generate(page, tool === 'grid' ? 9 : 1);
    if (tool === 'resize') assert.deepEqual([report.tools[tool][0].width, report.tools[tool][0].height], [640, 480]);
    if (tool === 'crop') assert.equal(report.tools[tool][0].width, report.tools[tool][0].height);
    if(['round','border'].includes(tool))assert.equal(report.tools[tool][0].width,report.tools[tool][0].height);
    if(tool==='photo')assert.deepEqual([report.tools[tool][0].width,report.tools[tool][0].height],[413,579]);
    if(['adjust','redact','border','round','photo'].includes(tool)){await app.callWxMethod('pageScrollTo',{selector:'#results',duration:0});await app.screenshot({path:path.join(output,`${tool}-result-${system.windowWidth}.png`)});}
    await page.callMethod('saveResults', { currentTarget: { dataset: {} } });
    await until(async () => !(await page.data('saving')), 'simulated album save');
    assert.equal(await page.data('error'), '');
    console.log(`${tool}: verified`);
  }
  for (const mode of ['batch', 'variants']) {
    const start = await app.reLaunch('/pages/index/index');
    await (await findTool(start, mode)).tap();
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
  report.networkCalls = await app.evaluate(() => getApp().__releaseCloud.calls);
  assert.deepEqual(report.networkCalls, [], 'local processing must never call the network');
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
  } finally { await app.disconnect(); }
});
