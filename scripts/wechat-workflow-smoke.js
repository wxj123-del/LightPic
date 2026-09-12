const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const automator = require('./helpers/ui-automator');
const { createCanvas, loadImage } = require('@napi-rs/canvas');

const projectPath = path.resolve(__dirname, '..');
const outputPath = path.join(projectPath, 'artifacts', 'wechat-smoke');
const endpoint = process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420';
let miniProgram;
let phase = 'connect';

async function waitUntil(check, label, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out`);
}

function event(key, value) {
  return { currentTarget: { dataset: { key } }, detail: { value } };
}

async function inspectOutput(result, name, expected = {}) {
  const base64 = await miniProgram.evaluate((filePath) => wx.getFileSystemManager().readFileSync(filePath, 'base64'), result.path);
  const buffer = Buffer.from(base64, 'base64');
  assert.ok(buffer.length > 100, `${name}: output must not be empty`);
  const decoded = await loadImage(buffer);
  assert.deepEqual([decoded.width, decoded.height], [result.width, result.height], `${name}: dimensions must match metadata`);
  if (expected.width) assert.deepEqual([decoded.width, decoded.height], [expected.width, expected.height], `${name}: exact requested dimensions`);
  if (expected.format) assert.equal(result.format, expected.format, `${name}: requested format`);
  if (result.format === 'png') assert.equal(buffer.subarray(1, 4).toString(), 'PNG', `${name}: actual PNG signature`);
  else assert.deepEqual(Array.from(buffer.subarray(0, 3)), [255, 216, 255], `${name}: actual JPEG signature`);
  if (expected.targetKB) assert.ok(buffer.length <= expected.targetKB * 1024, `${name}: output must fit target size`);
  assert.equal(buffer.length, result.size, `${name}: size metadata must match file`);
  const canvas = createCanvas(decoded.width, decoded.height);
  const context = canvas.getContext('2d');
  context.drawImage(decoded, 0, 0);
  const colors = new Set();
  for (let row = 1; row < 24; row++) {
    for (let col = 1; col < 24; col++) {
      colors.add(Array.from(context.getImageData(Math.floor(col * decoded.width / 24), Math.floor(row * decoded.height / 24), 1, 1).data).join(','));
    }
  }
  assert.ok(colors.size > 8, `${name}: output must retain image content`);
  if (expected.border) {
    const pixel = Array.from(context.getImageData(1, 1, 1, 1).data);
    pixel.forEach((value, index) => assert.ok(Math.abs(value - expected.border[index]) <= 6, `${name}: contain padding must preserve requested background`));
  }
  const output = path.join(outputPath, `${name}.${result.format}`);
  fs.writeFileSync(output, buffer);
  return {
    file: path.relative(projectPath, output), width: decoded.width, height: decoded.height,
    format: result.format, bytes: buffer.length, colors: colors.size,
    targetKB: expected.targetKB || 0,
    sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
  };
}

async function screenshot(name) {
  const system = await miniProgram.systemInfo();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const file = path.join(outputPath, `${name}-${system.windowWidth}.png`);
  await miniProgram.screenshot({ path: file });
  return path.relative(projectPath, file);
}

async function imageDifference(first, second) {
  const decoded = await Promise.all([first, second].map((item) => loadImage(path.join(projectPath, item.file))));
  const pixels = decoded.map((image) => {
    const context = createCanvas(image.width, image.height).getContext('2d');
    context.drawImage(image, 0, 0);
    return context.getImageData(0, 0, image.width, image.height).data;
  });
  assert.equal(pixels[0].length, pixels[1].length, 'image comparisons need the same dimensions');
  let sum = 0;
  for (let index = 0; index < pixels[0].length; index++) sum += Math.abs(pixels[0][index] - pixels[1][index]);
  return sum / pixels[0].length;
}

async function mockAlbum(check) {
  await miniProgram.evaluate(() => {
    const app = getApp();
    app.__workflowSmoke = { calls: 0 };
    app.__workflowSmokeOriginal = { getSetting: wx.getSetting, saveImageToPhotosAlbum: wx.saveImageToPhotosAlbum };
    wx.getSetting = (options) => options.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (options) => {
      app.__workflowSmoke.calls += 1;
      options.success({ errMsg: 'saveImageToPhotosAlbum:ok' });
    };
  });
  try { return await check(); }
  finally {
    await miniProgram.evaluate(() => {
      const app = getApp();
      Object.keys(app.__workflowSmokeOriginal).forEach((name) => { wx[name] = app.__workflowSmokeOriginal[name]; });
      delete app.__workflowSmokeOriginal;
      delete app.__workflowSmoke;
    });
  }
}

async function setConfig(page, options, scope) {
  for (const [key, value] of Object.entries(options)) {
    const change = event(key, value);
    if (scope) change.currentTarget.dataset.scope = scope;
    await page.callMethod('changeConfig', change);
  }
}

async function runExport(page, count, label) {
  const before = await page.data();
  const previousPaths = before.results.map((item) => item.path).join('|');
  const button = await page.$('.export-button');
  assert.ok(button, 'workflow export action must exist');
  await button.tap();
  await waitUntil(async () => {
    const data = await page.data();
    return data.busy || data.error !== before.error || data.results.map((item) => item.path).join('|') !== previousPaths;
  }, `${label} starts`);
  await waitUntil(async () => {
    const data = await page.data();
    if (data.error && !data.busy) throw new Error(`${label}: ${data.error}`);
    return !data.busy && data.results.length === count;
  }, label, 60000);
  const results = await page.data('results');
  assert.equal(new Set(results.map((item) => item.path)).size, count, `${label}: each output must have a distinct path`);
  return results;
}

async function loadDemo(page, count = 1) {
  await page.callMethod('loadPaths', Array(count).fill('/images/sample.jpg'));
  await waitUntil(async () => !(await page.data('importing')) && (await page.data('images')).length === count, 'sample import');
  const images = await page.data('images');
  assert.equal(new Set(images.map((item) => item.id)).size, count, 'duplicate source paths need distinct source IDs');
}

async function modal(answer, work) {
  await miniProgram.mockWxMethod('showModal', answer);
  try { return await work(); }
  finally { await miniProgram.restoreWxMethod('showModal'); }
}

async function testBatch() {
  let page = await miniProgram.reLaunch('/pages/workflow/index?mode=batch&demo=1');
  await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), 'batch initial demo');
  await loadDemo(page, 2);
  await setConfig(page, { resizeMode: 'longEdge', edge: 600, format: 'jpg', quality: 86, targetKB: 80,
    watermarkEnabled: true, watermarkText: 'LightPic batch test', fontSize: 32, opacity: 90, watermarkPosition: 'bottomRight' });
  const name = `Smoke ${Date.now()}`;
  await modal({ confirm: true, content: name }, () => page.callMethod('savePreset'));
  assert.equal(await page.data('presetName'), name, 'saved preset should become selected');
  assert.equal(await page.data('customPreset'), true, 'saved preset should be editable');
  const savedConfig = await page.data('config');
  const before = await runExport(page, 2, 'batch preset export');
  const files = [];
  for (let index = 0; index < before.length; index++) files.push(await inspectOutput(before[index], `batch-preset-${index + 1}`, { width: 600, height: 400, format: 'jpg', targetKB: 80 }));
  assert.equal(files[0].sha256, files[1].sha256, 'same source and preset should produce identical content');
  await screenshot('batch-results');
  const saveCalls = await mockAlbum(async () => {
    await page.callMethod('saveResults', { currentTarget: { dataset: {} } });
    assert.equal(await page.data('saving'), false, 'batch save must release saving state');
    assert.equal(await page.data('error'), '', 'mocked album save must succeed');
    return miniProgram.evaluate(() => getApp().__workflowSmoke.calls);
  });
  assert.equal(saveCalls, 2, 'batch save must save every output exactly once');

  page = await miniProgram.reLaunch('/pages/workflow/index?mode=batch&demo=1');
  await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), 'preset reload demo');
  const presets = await page.data('presets');
  const index = presets.findIndex((item) => item.name === name);
  assert.ok(index >= 0, 'custom preset must persist after page reload');
  await page.callMethod('choosePreset', { detail: { value: index } });
  assert.deepEqual(await page.data('config'), savedConfig, 'reloaded preset must preserve the complete configuration');
  const replay = await runExport(page, 1, 'reloaded preset export');
  const replayFile = await inspectOutput(replay[0], 'batch-preset-reloaded', { width: 600, height: 400, format: 'jpg', targetKB: 80 });
  assert.equal(replayFile.sha256, files[0].sha256, 'reloaded preset must produce the same output');
  await setConfig(page, { watermarkEnabled: false });
  const noWatermark = await runExport(page, 1, 'unwatermarked comparison');
  const noWatermarkFile = await inspectOutput(noWatermark[0], 'batch-no-watermark', { width: 600, height: 400, format: 'jpg', targetKB: 80 });
  assert.notEqual(noWatermarkFile.sha256, replayFile.sha256, 'watermark must change output content');
  await page.callMethod('choosePreset', { detail: { value: index } });
  await miniProgram.pageScrollTo(0);
  await screenshot('batch-editor');
  await modal({ confirm: false, cancel: true }, () => page.callMethod('deletePreset'));
  assert.ok((await page.data('presets')).some((item) => item.name === name), 'cancelled deletion must preserve preset');
  await modal({ confirm: true }, () => page.callMethod('deletePreset'));
  assert.ok(!(await page.data('presets')).some((item) => item.name === name), 'confirmed deletion must remove custom preset');
  return { files: [...files, replayFile, noWatermarkFile], presetPersistence: true, watermark: true, presetDelete: true, albumSave: { mocked: true, calls: saveCalls } };
}

async function editVariant(page, index, name, config) {
  await page.callMethod('editVariant', { currentTarget: { dataset: { index } } });
  await page.callMethod('changeDraftName', { detail: { value: name } });
  await setConfig(page, config, 'draft');
  await page.callMethod('saveVariant');
  assert.equal(await page.data('draftError'), '', 'valid variant must save');
  assert.equal((await page.data()).draft, null, 'successful variant save must close editor');
}

async function testVariants() {
  phase = 'variant editor setup';
  let page = await miniProgram.reLaunch('/pages/workflow/index?mode=variants');
  await loadDemo(page, 2);
  await editVariant(page, 0, 'Square 400', { width: 400, height: 400, fit: 'cover', format: 'jpg', quality: 90, targetKB: 80 });
  await editVariant(page, 1, 'Wide 640', { width: 640, height: 360, fit: 'contain', format: 'png', background: '#ffffff' });
  await editVariant(page, 2, 'Portrait 300', { width: 300, height: 450, fit: 'cover', format: 'jpg', quality: 90, targetKB: 40 });
  const variants = await page.data('variants');
  const selectedIds = variants.slice(0, 3).map((item) => item.id);
  await page.callMethod('toggleVariants', { detail: { value: selectedIds } });
  assert.equal(await page.data('outputCount'), 6, 'output count must be images multiplied by selected specifications');
  const results = await runExport(page, 6, 'multi-spec export');
  phase = 'inspect six variants';
  const expected = [
    { width: 400, height: 400, format: 'jpg', targetKB: 80 },
    { width: 640, height: 360, format: 'png', border: [255, 255, 255, 255] },
    { width: 300, height: 450, format: 'jpg', targetKB: 40 },
  ];
  const files = [];
  for (let index = 0; index < results.length; index++) {
    assert.equal(results[index].variantId, selectedIds[index % 3], 'output metadata must identify specification');
    assert.equal(results[index].targetMet, true, 'normal byte budgets must be met');
    files.push(await inspectOutput(results[index], `variants-${index + 1}`, expected[index % 3]));
  }
  const duplicateColorDeltas = [];
  for (let index = 0; index < 3; index++) {
    const delta = await imageDifference(files[index], files[index + 3]);
    assert.ok(delta < 2, 'duplicate sources must preserve the same content within native resampling variation');
    duplicateColorDeltas.push(delta);
  }
  assert.equal(new Set(files.slice(0, 3).map((file) => file.sha256)).size, 3, 'specifications must produce different output content');
  await screenshot('variants-results');

  phase = 'reload variants';
  page = await miniProgram.reLaunch('/pages/workflow/index?mode=variants&demo=1');
  await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), 'reloaded variants demo');
  const reloaded = await page.data('variants');
  assert.deepEqual(reloaded.slice(0, 3).map((item) => [item.id, item.width, item.height, item.format, item.targetKB]),
    variants.slice(0, 3).map((item) => [item.id, item.width, item.height, item.format, item.targetKB]), 'variant configurations must persist');
  await miniProgram.pageScrollTo(0);
  await screenshot('variants-editor');
  phase = 'empty selection error';
  await page.callMethod('toggleVariants', { detail: { value: [] } });
  await page.callMethod('process');
  assert.match(await page.data('error'), /至少选择/, 'empty specifications must show an actionable error');
  assert.equal(await page.data('busy'), false, 'invalid selection must not start processing');
  await page.callMethod('toggleVariants', { detail: { value: [selectedIds[0]] } });
  phase = 'invalid draft dimensions';
  await page.callMethod('editVariant', { currentTarget: { dataset: { index: 0 } } });
  await setConfig(page, { width: 0 }, 'draft');
  await page.callMethod('saveVariant');
  assert.ok(await page.data('draftError'), 'invalid dimensions must remain in the editor with an error');
  assert.ok(await page.data('draft'), 'invalid variant must remain editable');
  await setConfig(page, { width: 400, targetKB: 1 }, 'draft');
  await page.callMethod('saveVariant');
  phase = 'unreachable target export';
  const limited = await runExport(page, 1, 'unreachable byte budget');
  assert.equal(limited[0].targetMet, false, 'unreachable byte budget must be explicit');
  assert.match(limited[0].warning, /未能达到/, 'unreachable target must have a warning');
  assert.match(await page.data('resultSummary'), /超出体积/, 'result summary must expose unmet target');
  const limitedFile = await inspectOutput(limited[0], 'variants-unmet-target', { width: 400, height: 400, format: 'jpg' });
  await screenshot('variants-unmet-target');
  return { files: [...files, limitedFile], count: 6, duplicateColorDeltas, persistence: true, invalidSelection: true, invalidDimensions: true, unreachableTarget: true };
}

async function testCancellation() {
  phase = 'cancellation';
  const page = await miniProgram.reLaunch('/pages/workflow/index?mode=batch&demo=1');
  await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), 'cancellation demo');
  await miniProgram.evaluate(() => {
    const app = getApp();
    app.__workflowCanvasOriginal = wx.canvasToTempFilePath;
    app.__workflowCanvasStarted = false;
    wx.canvasToTempFilePath = (options, owner) => {
      app.__workflowCanvasStarted = true;
      setTimeout(() => app.__workflowCanvasOriginal(options, owner), 500);
    };
  });
  try {
    await miniProgram.evaluate(() => { getCurrentPages().slice(-1)[0].process(); return true; });
    await waitUntil(() => miniProgram.evaluate(() => getApp().__workflowCanvasStarted), 'native canvas export starts');
    await page.callMethod('cancelProcess');
    await waitUntil(async () => !(await page.data('busy')), 'cancelled processing settles');
    assert.match(await page.data('error'), /取消/, 'cancel must report cancellation');
    assert.equal((await page.data('results')).length, 0, 'cancel during first export must not retain incomplete results');
  } finally {
    await miniProgram.evaluate(() => {
      const app = getApp();
      wx.canvasToTempFilePath = app.__workflowCanvasOriginal;
      delete app.__workflowCanvasOriginal;
      delete app.__workflowCanvasStarted;
    });
  }
  await runExport(page, 1, 'recovery after cancellation');
  await page.callMethod('loadPaths', ['/images/does-not-exist.jpg']);
  assert.ok(await page.data('error'), 'invalid image must show error');
  assert.equal(await page.data('importing'), false, 'failed import must release state');
  assert.equal((await page.data('images')).length, 1, 'failed replacement must preserve previous image');
  return { cancellation: true, retryAfterCancel: true, invalidImport: true };
}

async function testStorageFailure() {
  phase = 'storage failure';
  const page = await miniProgram.reLaunch('/pages/workflow/index?mode=variants&demo=1');
  await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), 'storage failure demo');
  const before = await page.data('variants');
  await miniProgram.evaluate(() => {
    const app = getApp();
    app.__workflowStorageOriginal = wx.setStorageSync;
    wx.setStorageSync = (key, value) => {
      if (key === 'lightpic.workflow-variants.v1') throw new Error('smoke storage full');
      return app.__workflowStorageOriginal(key, value);
    };
  });
  try {
    const choice = await page.$('.variant-choice');
    assert.ok(choice, 'specification selection must exist');
    await choice.tap();
    await waitUntil(async () => !!(await page.data('error')), 'storage failure feedback');
    assert.deepEqual(await page.data('variants'), before, 'failed settings write must preserve saved state');
    const checkbox = await page.$('checkbox');
    assert.equal(String(await checkbox.property('checked')), String(before[0].selected), 'checkbox must revert after a failed settings write');
  } finally {
    await miniProgram.evaluate(() => {
      wx.setStorageSync = getApp().__workflowStorageOriginal;
      delete getApp().__workflowStorageOriginal;
    });
  }
  return { selectionWriteFailure: true, checkboxRollback: true };
}

async function screenshotDialog(page) {
  await miniProgram.pageScrollTo(0);
  await page.callMethod('editVariant', { currentTarget: { dataset: { index: 0 } } });
  await screenshot('workflow-variant-dialog');
  const sheet = await page.$('.sheet-scroll');
  assert.ok(sheet, 'specification editor must scroll');
  await sheet.scrollTo(0, 1000);
  await waitUntil(async () => Number(await sheet.property('scrollTop')) > 0, 'specification editor scroll');
  await screenshot('workflow-variant-dialog-bottom');
  await page.callMethod('closeDraft');
}

async function main() {
  fs.mkdirSync(outputPath, { recursive: true });
  miniProgram = await automator.connect({ wsEndpoint: endpoint });
  const system = await miniProgram.systemInfo();
  if (process.env.LIGHTPIC_WORKFLOW_SCREENSHOT_ONLY === '1') {
    for (const mode of ['batch', 'variants']) {
      const page = await miniProgram.reLaunch(`/pages/workflow/index?mode=${mode}&demo=1`);
      await waitUntil(async () => (await page.data('images')).length === 1 && !(await page.data('importing')), `${mode} screenshot sample`);
      await screenshot(`workflow-${mode}`);
      await miniProgram.pageScrollTo(420);
      await screenshot(`workflow-${mode}-settings`);
      if (mode === 'variants') await screenshotDialog(page);
    }
    await miniProgram.pageScrollTo(0);
    return;
  }
  const storageKeys = ['lightpic.workflow-presets.v1', 'lightpic.workflow-variants.v1'];
  const backup = await miniProgram.evaluate((keys) => {
    const existing = wx.getStorageInfoSync().keys;
    return keys.map((key) => ({ key, exists: existing.indexOf(key) >= 0, value: wx.getStorageSync(key) }));
  }, storageKeys);
  try {
    await miniProgram.evaluate((keys) => keys.forEach((key) => wx.removeStorageSync(key)), storageKeys);
    for (const mode of ['batch', 'variants']) {
      const home = await miniProgram.reLaunch('/pages/index/index');
      const button = await home.$(`[data-mode="${mode}"]`);
      assert.ok(button, `home must expose ${mode} workflow`);
      if (mode === 'batch') await screenshot('workflow-home');
      await button.tap();
      await waitUntil(async () => (await miniProgram.currentPage()).path === 'pages/workflow/index', `${mode} home navigation`);
      assert.equal(await (await miniProgram.currentPage()).data('mode'), mode, 'home action must select intended workflow');
    }
    const only = process.env.LIGHTPIC_WORKFLOW_ONLY;
    const batch = !only || only === 'batch' ? await testBatch() : null;
    if (batch) {
      fs.writeFileSync(path.join(outputPath, 'workflow-batch-report.json'), `${JSON.stringify({ testedAt: new Date().toISOString(), system, batch }, null, 2)}\n`);
      console.log('Batch presets, replay, watermark and mocked album save passed');
    }
    const variants = !only || only === 'variants' ? await testVariants() : null;
    if (variants) {
      fs.writeFileSync(path.join(outputPath, 'workflow-variants-report.json'), `${JSON.stringify({ testedAt: new Date().toISOString(), system, variants }, null, 2)}\n`);
      console.log('Six multi-spec outputs, persistent settings and target-size handling passed');
    }
    const states = !only || only === 'states' ? await testCancellation() : null;
    if (states) console.log('Cancellation, recovery and invalid import passed');
    const storage = !only || only === 'states' ? await testStorageFailure() : null;
    if (storage) console.log('Storage failure checkbox rollback passed');
    const reportName = only ? `workflow-${only}-report.json` : 'batch-variants-report.json';
    fs.writeFileSync(path.join(outputPath, reportName), `${JSON.stringify({ testedAt: new Date().toISOString(), system, homeEntry: true, batch, variants, states, storage }, null, 2)}\n`);
  } finally {
    await miniProgram.evaluate((items) => {
      items.forEach((item) => { if (item.exists) wx.setStorageSync(item.key, item.value); else wx.removeStorageSync(item.key); });
    }, backup);
    const page = await miniProgram.reLaunch('/pages/workflow/index?mode=variants&demo=1');
    await waitUntil(async () => (await page.data('images')).length === 1, 'restore workflow demo');
    await screenshot('workflow-variants');
  }
}

main().catch((error) => {
  console.error(`Workflow phase: ${phase}`);
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(async () => { if (miniProgram) await miniProgram.disconnect(); });
