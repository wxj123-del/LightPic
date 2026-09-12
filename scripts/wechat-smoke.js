const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const automator = require('./helpers/ui-automator');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const projectPath = path.resolve(__dirname, '..');
const outputPath = path.join(projectPath, 'artifacts', 'wechat-smoke');
const endpoint = process.env.WECHAT_AUTOMATION_ENDPOINT;
const selectedTools = process.env.LIGHTPIC_SMOKE_ONLY_WORKFLOWS === '1' ? [] :
  (process.env.LIGHTPIC_SMOKE_TOOLS || 'compress,crop,resize,watermark,grid,collage,convert').split(',');
let miniProgram;

function timeout(promise, label, milliseconds = 60000) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), milliseconds); }),
  ]).finally(() => clearTimeout(timer));
}

async function waitUntil(check, label, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await timeout(check(), label, 10000)) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label} timed out`);
}

async function inspectOutput(result, name) {
  const base64 = await miniProgram.evaluate((filePath) => {
    return wx.getFileSystemManager().readFileSync(filePath, 'base64');
  }, result.path);
  const buffer = Buffer.from(base64, 'base64');
  assert.ok(buffer.length > 100, `${name}: output file is empty`);
  const output = path.join(outputPath, `${name}.${result.format}`);
  fs.writeFileSync(output, buffer);
  const decoded = await loadImage(buffer);
  assert.equal(decoded.width, result.width, `${name}: width metadata disagrees with image`);
  assert.equal(decoded.height, result.height, `${name}: height metadata disagrees with image`);
  const canvas = createCanvas(32, 32);
  const context = canvas.getContext('2d');
  context.drawImage(decoded, 0, 0, 32, 32);
  const pixels = context.getImageData(0, 0, 32, 32).data;
  const colors = new Set();
  for (let index = 0; index < pixels.length; index += 4) colors.add(`${pixels[index]},${pixels[index + 1]},${pixels[index + 2]},${pixels[index + 3]}`);
  assert.ok(colors.size > 8, `${name}: image is blank or unexpectedly uniform`);
  return {
    file: path.relative(projectPath, output), width: decoded.width, height: decoded.height,
    bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

async function runTool(tool) {
  console.log(`${tool}: importing sample`);
  const page = await miniProgram.reLaunch(`/pages/editor/index?tool=${tool}&demo=1`);
  assert.ok(page, `${tool}: editor navigation failed`);
  await waitUntil(async () => !!(await page.data('active')), `${tool}: sample import`);
  await waitUntil(async () => !!(await page.data('frameStyle')), `${tool}: preview layout`);
  const active = await page.data('active');

  if (tool === 'compress') {
    await page.callMethod('updateOption', 'quality', 55);
    await page.callMethod('updateOption', 'targetKB', 200);
  }
  if (tool === 'crop') {
    await page.callMethod('setRatio', { currentTarget: { dataset: { index: 1 } } });
  }
  if (tool === 'resize') {
    await page.callMethod('updateOption', 'keepRatio', false);
    await page.callMethod('updateOption', 'width', 640);
    await page.callMethod('updateOption', 'height', 480);
  }
  if (tool === 'watermark') {
    await page.callMethod('updateOption', 'watermarkText', 'LightPic test');
    await page.callMethod('updateOption', 'watermarkPosition', 'tile');
    await page.callMethod('updateOption', 'fontSize', 72);
  }
  if (tool === 'collage') {
    await page.callMethod('loadPaths', ['/images/sample.jpg', '/images/sample.jpg', '/images/sample.jpg']);
    await page.callMethod('updateOption', 'width', 1200);
    await page.callMethod('updateOption', 'columns', 2);
  }
  if (tool === 'convert') await page.callMethod('updateOption', 'format', 'png');

  await miniProgram.screenshot({ path: path.join(outputPath, `${tool}-editor.png`) });
  console.log(`${tool}: exporting image`);
  const processButton = await page.$('.export-button');
  if (processButton) await processButton.tap();
  else await page.callMethod('process');
  await waitUntil(async () => {
    const data = await page.data();
    if (data.error && !data.busy) throw new Error(`${tool}: ${data.error}`);
    return !data.busy && data.results.length > 0;
  }, `${tool}: image export`, 60000);

  const results = await page.data('results');
  assert.equal(results.length, tool === 'grid' ? 9 : 1, `${tool}: unexpected result count`);
  if (tool === 'crop') assert.equal(results[0].width, results[0].height, 'square crop must remain square');
  if (tool === 'resize') assert.deepEqual([results[0].width, results[0].height], [640, 480]);
  if (tool === 'collage') assert.deepEqual([results[0].width, results[0].height], [1200, 1200]);
  if (tool === 'convert') assert.equal(results[0].format, 'png');
  if (tool === 'compress') assert.ok(results[0].size <= 200 * 1024, 'target-size compression must fit requested limit');
  const files = [];
  for (let index = 0; index < results.length; index++) files.push(await inspectOutput(results[index], `${tool}-${index + 1}`));
  if (tool === 'grid') {
    assert.equal(new Set(files.map((item) => item.sha256)).size, 9, 'grid cells must not repeat the same canvas export');
    assert.equal(files.slice(0, 3).reduce((sum, item) => sum + item.width, 0), active.width, 'grid must preserve horizontal remainder pixels');
    assert.equal([files[0], files[3], files[6]].reduce((sum, item) => sum + item.height, 0), active.height, 'grid must preserve vertical remainder pixels');
  }
  await miniProgram.screenshot({ path: path.join(outputPath, `${tool}-result.png`) });
  if (tool === 'convert') {
    await miniProgram.mockWxMethod('getSetting', { authSetting: { 'scope.writePhotosAlbum': true } });
    await miniProgram.mockWxMethod('saveImageToPhotosAlbum', { errMsg: 'saveImageToPhotosAlbum:ok' });
    try {
      await page.callMethod('saveResults', { currentTarget: { dataset: { index: 0 } } });
      assert.equal(await page.data('saving'), false, 'save flow must settle');
      assert.equal(await page.data('error'), '', 'save flow should succeed with album access');
    } finally {
      await miniProgram.restoreWxMethod('getSetting');
      await miniProgram.restoreWxMethod('saveImageToPhotosAlbum');
    }
    await page.callMethod('reuseResult', { currentTarget: { dataset: { index: 0 } } });
    await waitUntil(async () => (await page.data('active')).path === results[0].path, 'reuse exported result');
    assert.equal((await page.data('results')).length, 0, 'reusing a result must clear stale exports');
  }
  const entry = { tool, original: { width: active.width, height: active.height, bytes: active.size }, summary: await page.data('resultSummary'), files };
  console.log(`${tool}: ${files.length} output(s), ${files.map((item) => `${item.width}x${item.height}`).join(', ')}`);
  return entry;
}

async function runHistoryWorkflow() {
  let historyPage = await miniProgram.reLaunch('/pages/history/index');
  await waitUntil(async () => !(await historyPage.data('loading')), 'history loaded');
  const entries = await historyPage.data('entries');
  assert.ok(entries.length > 0, 'processed images should be saved in persistent history');
  const first = entries[0];
  assert.ok(first.path.includes('/lightpic-history/'), 'history must use persistent files');
  await miniProgram.reLaunch('/pages/index/index');
  historyPage = await miniProgram.reLaunch('/pages/history/index');
  await waitUntil(async () => !(await historyPage.data('loading')), 'history reloaded');
  assert.ok((await historyPage.data('entries')).some((entry) => entry.id === first.id), 'history must survive page re-entry');
  await miniProgram.screenshot({ path: path.join(outputPath, 'history.png') });

  await miniProgram.evaluate(() => {
    const app = getApp();
    app.__lightpicSmoke = { albumCalls: 0, permissionPrompts: 0, settingCalls: 0 };
    app.__lightpicSmokeOriginal = { saveImageToPhotosAlbum: wx.saveImageToPhotosAlbum, showModal: wx.showModal, openSetting: wx.openSetting };
    wx.saveImageToPhotosAlbum = (options) => {
      app.__lightpicSmoke.albumCalls += 1;
      if (app.__lightpicSmokeDeny) options.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' });
      else options.success({ errMsg: 'saveImageToPhotosAlbum:ok' });
    };
    wx.showModal = (options) => {
      app.__lightpicSmoke.permissionPrompts += 1;
      options.success({ confirm: false, cancel: true });
    };
    wx.openSetting = (options) => {
      app.__lightpicSmoke.settingCalls += 1;
      if (options.success) options.success({ authSetting: {} });
    };
  });
  try {
    await historyPage.callMethod('save', { currentTarget: { dataset: { path: first.path } } });
    assert.equal(await historyPage.data('busy'), false, 'successful history save must release busy state');
    await miniProgram.evaluate(() => { getApp().__lightpicSmokeDeny = true; });
    await historyPage.callMethod('save', { currentTarget: { dataset: { path: first.path } } });
    await waitUntil(async () => {
      const calls = await miniProgram.evaluate(() => getApp().__lightpicSmoke);
      return calls.albumCalls === 2 && calls.permissionPrompts === 1;
    }, 'album denial permission prompt');
    assert.equal(await historyPage.data('busy'), false, 'denied history save must release busy state');
    const calls = await miniProgram.evaluate(() => getApp().__lightpicSmoke);
    assert.deepEqual(calls, { albumCalls: 2, permissionPrompts: 1, settingCalls: 0 }, 'album denial must show permission prompt and respect cancellation');
  } finally {
    await miniProgram.evaluate(() => {
      const app = getApp();
      Object.keys(app.__lightpicSmokeOriginal).forEach((name) => { wx[name] = app.__lightpicSmokeOriginal[name]; });
      delete app.__lightpicSmokeOriginal;
      delete app.__lightpicSmokeDeny;
      delete app.__lightpicSmoke;
    });
  }
  const edit = await historyPage.$('.edit-button');
  assert.ok(edit, 'history edit action must exist');
  await edit.tap();
  await waitUntil(async () => (await miniProgram.currentPage()).path === 'pages/editor/index', 'open history image editor');
  const editor = await miniProgram.currentPage();
  await waitUntil(async () => !!(await editor.data('active')), 'load history image');
  const working = await editor.data('active');
  assert.ok(working.path.includes('/lightpic-working-'), 'continue editing must protect the input with a working copy');
  assert.deepEqual([working.width, working.height, working.size], [first.width, first.height, first.size], 'working copy must retain the selected result');
  assert.ok(await miniProgram.evaluate((original, copied) => {
    const fs = wx.getFileSystemManager();
    return fs.readFileSync(original, 'base64') === fs.readFileSync(copied, 'base64');
  }, first.path, working.path), 'working copy must preserve exact file bytes');
  await miniProgram.screenshot({ path: path.join(outputPath, 'history-continue-editing.png') });
  await miniProgram.reLaunch('/pages/index/index');
  await waitUntil(async () => miniProgram.evaluate((filePath) => {
    try { wx.getFileSystemManager().accessSync(filePath); return false; } catch (_) { return true; }
  }, working.path), 'working copy cleanup after editor unload');
  console.log(`history: ${entries.length} persistent files; re-entry, continue editing, album success/denial verified`);
  return { count: entries.length, reentry: true, continueEditing: true, albumSuccess: 'mocked', albumDenied: 'mocked' };
}

async function main() {
  fs.mkdirSync(outputPath, { recursive: true });
  miniProgram = await timeout(endpoint
    ? automator.connect({ wsEndpoint: endpoint })
    : automator.launch({ projectPath, cliPath: process.env.WECHAT_DEVTOOLS_CLI || '/Applications/wechatwebdevtools.app/Contents/MacOS/cli', timeout: 60000 }), 'WeChat automation connection', 70000);
  console.log('Connected to WeChat automation');
  const system = await timeout(miniProgram.systemInfo(), 'WeChat simulator readiness');
  console.log('Simulator ready');
  const home = await miniProgram.reLaunch('/pages/index/index');
  await home.waitFor(300);
  await miniProgram.screenshot({ path: path.join(outputPath, 'home.png') });
  const reports = [];
  for (const tool of selectedTools) reports.push(await runTool(tool));
  if (reports.length) {
    const reportFile = path.join(outputPath, 'report.json');
    let previous = [];
    if (fs.existsSync(reportFile)) previous = JSON.parse(fs.readFileSync(reportFile, 'utf8')).reports || [];
    const merged = previous.filter((item) => !reports.some((report) => report.tool === item.tool)).concat(reports);
    fs.writeFileSync(reportFile, `${JSON.stringify({ testedAt: new Date().toISOString(), system, reports: merged }, null, 2)}\n`);
  }
  const workflows = await runHistoryWorkflow();
  fs.writeFileSync(path.join(outputPath, 'workflow-report.json'), `${JSON.stringify({ testedAt: new Date().toISOString(), workflows }, null, 2)}\n`);
  await miniProgram.reLaunch('/pages/index/index');
  console.log(`Verified ${reports.length} tools. Evidence: ${outputPath}`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(async () => { if (miniProgram) await miniProgram.disconnect(); });
