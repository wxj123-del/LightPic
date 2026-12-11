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

async function waitUntil(check, label, milliseconds = 30000) {
  const deadline = Date.now() + milliseconds;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label} timed out`);
}

async function previewPixels() {
  await miniProgram.pageScrollTo(0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  const page = await miniProgram.currentPage();
  const element = await page.$('.pixel-image');
  assert.ok(element, 'live pixel preview image must exist');
  const size = await element.size();
  const offset = await element.offset();
  const system = await miniProgram.systemInfo();
  const data = await page.data();
  const previewBase64 = await miniProgram.evaluate((filePath) => wx.getFileSystemManager().readFileSync(filePath, 'base64'), data.pixelPreviewPath);
  const previewImage = await loadImage(Buffer.from(previewBase64, 'base64'));
  const sourceContext = createCanvas(previewImage.width, previewImage.height).getContext('2d');
  sourceContext.drawImage(previewImage, 0, 0);
  const screenshot = await loadImage(Buffer.from(await miniProgram.screenshot(), 'base64'));
  const scale = screenshot.width / system.screenWidth;
  const canvas = createCanvas(screenshot.width, screenshot.height);
  const context = canvas.getContext('2d');
  context.drawImage(screenshot, 0, 0);
  const columns = Math.ceil(data.active.width / data.options.pixelSize);
  const rows = Math.ceil(data.active.height / data.options.pixelSize);
  const samples = [];
  const sourceSamples = [];
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const x = Math.floor((offset.left + (column + 0.5) * size.width / columns) * scale);
      const y = Math.floor((offset.top + system.screenHeight - system.windowHeight + (row + 0.5) * size.height / rows) * scale);
      samples.push(Array.from(context.getImageData(x, y, 1, 1).data));
      sourceSamples.push(Array.from(sourceContext.getImageData(Math.floor((column + 0.5) * previewImage.width / columns),
        Math.floor((row + 0.5) * previewImage.height / rows), 1, 1).data));
    }
  }
  return { width: size.width, height: size.height, columns, rows, colors: new Set(samples.map((sample) => sample.join(','))).size,
    hash: crypto.createHash('sha256').update(JSON.stringify(samples)).digest('hex'),
    sourceWidth: previewImage.width, sourceHeight: previewImage.height, sourceSamples };
}

async function waitForPreview(page, previousHash) {
  let pixels;
  await waitUntil(async () => {
    const data = await page.data();
    if (data.error) throw new Error(data.error);
    if (data.pixelPreviewError) throw new Error(data.pixelPreviewError);
    if (!data.pixelPreviewReady || data.pixelPreviewBusy) return false;
    pixels = await previewPixels();
    return pixels && pixels.colors > 8 && pixels.hash !== previousHash;
  }, 'pixel image preview');
  return pixels;
}

async function inspectOutput(result, name, pixelSize, preview) {
  const base64 = await miniProgram.evaluate((filePath) => wx.getFileSystemManager().readFileSync(filePath, 'base64'), result.path);
  const buffer = Buffer.from(base64, 'base64');
  const image = await loadImage(buffer);
  assert.deepEqual([image.width, image.height], [1200, 800], `${name}: preserve original dimensions`);
  assert.deepEqual([result.width, result.height], [image.width, image.height], `${name}: accurate metadata`);
  const output = path.join(outputPath, `${name}.${result.format}`);
  fs.writeFileSync(output, buffer);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, image.width, image.height).data;
  const columns = Math.ceil(image.width / pixelSize);
  const rows = Math.ceil(image.height / pixelSize);
  const colors = new Set();
  let previewMaxColorDelta = 0;
  if (result.format === 'png') {
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const x0 = Math.floor(column * image.width / columns);
        const x1 = Math.floor((column + 1) * image.width / columns);
        const y0 = Math.floor(row * image.height / rows);
        const y1 = Math.floor((row + 1) * image.height / rows);
        const reference = (y0 * image.width + x0) * 4;
        if (preview) {
          const sample = preview.sourceSamples[row * columns + column];
          for (let channel = 0; channel < 4; channel++) {
            const delta = Math.abs(pixels[reference + channel] - sample[channel]);
            previewMaxColorDelta = Math.max(previewMaxColorDelta, delta);
            assert.equal(delta, 0, `${name}: preview block ${column},${row} must match exported color exactly`);
          }
        }
        colors.add(Array.from(pixels.slice(reference, reference + 4)).join(','));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const offset = (y * image.width + x) * 4;
            for (let channel = 0; channel < 4; channel++) {
              assert.equal(pixels[offset + channel], pixels[reference + channel], `${name}: block ${column},${row} must be solid through its edge`);
            }
          }
        }
      }
    }
    assert.ok(colors.size > 8, `${name}: exported pixels must retain image content`);
  }
  return {
    file: path.relative(projectPath, output), width: image.width, height: image.height,
    bytes: buffer.length, sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    pixelSize, columns, rows, blocks: columns * rows, solidBlocks: result.format === 'png', colors: colors.size,
    previewBlocksMatch: !!preview, previewMaxColorDelta,
  };
}

async function exportImages(page, name, pixelSize, count = 1, preview) {
  const button = await page.$('.export-button');
  assert.ok(button, 'export action must exist');
  await button.tap();
  await waitUntil(async () => {
    const data = await page.data();
    if (data.error && !data.busy) throw new Error(data.error);
    return !data.busy && data.results.length === count;
  }, `${name} export`, 60000);
  const results = await page.data('results');
  assert.equal(new Set(results.map((result) => result.path)).size, count, 'batch files must have distinct paths');
  const files = [];
  for (let index = 0; index < results.length; index++) files.push(await inspectOutput(results[index], `${name}-${index + 1}`, pixelSize, preview));
  return files;
}

async function main() {
  fs.mkdirSync(outputPath, { recursive: true });
  console.log('Connecting to WeChat automation');
  miniProgram = await automator.connect({ wsEndpoint: endpoint });
  console.log('Reading simulator dimensions');
  const system = await miniProgram.systemInfo();
  if (process.env.LIGHTPIC_PIXELATE_SCREENSHOT_ONLY === '1') {
    const page = await miniProgram.reLaunch('/pages/editor/index?tool=pixelate&demo=1');
    await waitForPreview(page);
    await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-editor-${system.windowWidth}.png`) });
    await miniProgram.pageScrollTo(400);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-settings-${system.windowWidth}.png`) });
    await miniProgram.pageScrollTo(0);
    console.log(`Pixelation screenshot captured at ${system.windowWidth} px`);
    return;
  }
  console.log(`Opening home at ${system.windowWidth} px`);
  const home = await miniProgram.reLaunch('/pages/index/index');
  const tool = await require('./helpers/home-tools').findTool(home, 'pixelate');
  assert.ok(tool, 'home must expose the pixelate tool');
  await tool.tap();
  await waitUntil(async () => (await miniProgram.currentPage()).path === 'pages/editor/index', 'pixelate editor navigation');
  let page = await miniProgram.currentPage();
  assert.equal(await page.data('tool'), 'pixelate', 'home action must select pixelation');
  console.log('Loading sample through editor action');
  const demo = await page.$('.demo-button');
  assert.ok(demo, 'sample import action must exist');
  await demo.tap();
  console.log('Sample button tapped');
  await waitUntil(async () => !!(await page.data('active')), 'sample import');
  console.log('Sample imported; reading preview');
  const initialPreview = await waitForPreview(page);
  console.log('Preview ready; changing pixel sizes');
  assert.equal(await page.data('canBatch'), true, 'pixelate must allow batch processing');
  const slider = await page.$('slider[data-key="pixelSize"]');
  assert.ok(slider, 'pixel size slider must exist');
  await page.callMethod('changeOption', { currentTarget: { dataset: { key: 'pixelSize' } }, detail: { value: 16 } });
  await waitUntil(async () => (await page.data('options')).pixelSize === 16, '16 px slider event');
  const finePreview = await waitForPreview(page, initialPreview.hash);
  await page.callMethod('updateOption', 'format', 'png');
  await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-16-editor-${system.windowWidth}.png`) });
  const fine = (await exportImages(page, 'pixelate-16', 16, 1, finePreview))[0];
  console.log('16 px PNG verified');

  await page.callMethod('changeOption', { currentTarget: { dataset: { key: 'pixelSize' } }, detail: { value: 64 } });
  await waitUntil(async () => (await page.data('options')).pixelSize === 64, '64 px slider event');
  const coarsePreview = await waitForPreview(page, finePreview.hash);
  await miniProgram.pageScrollTo(0);
  await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-64-editor-${system.windowWidth}.png`) });
  const coarse = (await exportImages(page, 'pixelate-64', 64, 1, coarsePreview))[0];
  console.log('64 px PNG verified');
  assert.ok(fine.blocks > coarse.blocks, 'larger pixels must produce fewer blocks');
  assert.notEqual(fine.sha256, coarse.sha256, 'pixel size must change the exported image');
  assert.ok(finePreview.colors > coarsePreview.colors, 'larger preview pixels must reduce unique block colors');
  await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-result-${system.windowWidth}.png`) });

  await page.callMethod('loadPaths', ['/images/sample.jpg', '/images/sample.jpg']);
  await waitUntil(async () => (await page.data('images')).length === 2 && !(await page.data('importing')), 'batch import');
  await waitForPreview(page);
  await page.callMethod('updateOption', 'format', 'jpg');
  const batch = await exportImages(page, 'pixelate-batch-jpg', 64, 2);
  await miniProgram.mockWxMethod('getSetting', { authSetting: { 'scope.writePhotosAlbum': true } });
  await miniProgram.mockWxMethod('saveImageToPhotosAlbum', { errMsg: 'saveImageToPhotosAlbum:ok' });
  try {
    await page.callMethod('saveResults', { currentTarget: { dataset: {} } });
    assert.equal(await page.data('saving'), false, 'batch save must settle');
    assert.equal(await page.data('error'), '', 'batch save should succeed with album access');
  } finally {
    await miniProgram.restoreWxMethod('getSetting');
    await miniProgram.restoreWxMethod('saveImageToPhotosAlbum');
  }

  page = await miniProgram.reLaunch('/pages/editor/index?tool=pixelate&demo=1');
  await waitForPreview(page);
  await miniProgram.screenshot({ path: path.join(outputPath, `pixelate-editor-${system.windowWidth}.png`) });
  [initialPreview, finePreview, coarsePreview].forEach((preview) => { delete preview.sourceSamples; });
  const report = { testedAt: new Date().toISOString(), system, homeEntry: true, sampleImport: true,
    changeHandlers: [16, 64], previews: { initial: initialPreview, fine: finePreview, coarse: coarsePreview },
    files: [fine, coarse, ...batch], batchSave: 'mocked' };
  fs.writeFileSync(path.join(outputPath, 'pixelate-report.json'), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`Pixelation verified: ${fine.blocks} -> ${coarse.blocks} solid PNG blocks; JPG batch; previews; mocked save.`);
  console.log(`Evidence: ${outputPath}`);
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(async () => { if (miniProgram) await miniProgram.disconnect(); });
