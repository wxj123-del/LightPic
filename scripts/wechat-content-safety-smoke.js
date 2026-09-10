const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('miniprogram-automator');
const config = require('../miniprogram/config/content-safety');

const output = path.resolve(__dirname, '../artifacts/wechat-smoke');
const endpoint = process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420';
let miniProgram;

async function waitUntil(check, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out`);
}

async function screenshot(name, width) {
  await miniProgram.pageScrollTo(0);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const file = path.join(output, `content-safety-${name}-${width}.png`);
  await miniProgram.screenshot({ path: file });
  return file;
}

async function inspectImport(route, name, width) {
  const page = await miniProgram.reLaunch(route);
  await waitUntil(async () => {
    const data = await page.data();
    return !data.importing && data.importStatus === 'failed';
  }, `${name} unconfigured import rejection`);
  let data = await page.data();
  assert.match(data.importError, /尚未配置/, `${name}: configuration error must be clear`);
  assert.equal(data.images.length, 0, `${name}: unreviewed source must not enter the editor`);
  assert.equal(data.results.length, 0, `${name}: unreviewed source must not create results`);
  assert.ok(!data.active, `${name}: unreviewed image must not become active`);
  const retry = await page.$('.safety-action');
  assert.ok(retry, `${name}: retry action must be visible`);
  await retry.tap();
  await new Promise((resolve) => setTimeout(resolve, 200));
  await waitUntil(async () => !(await page.data('importing')), `${name} retry settles`);
  data = await page.data();
  assert.equal(data.images.length, 0, `${name}: retry without configuration must still block import`);
  assert.match(data.importError, /尚未配置/, `${name}: retry must retain configuration explanation`);
  await page.callMethod('process');
  assert.equal(await page.data('busy'), false, `${name}: processing must not start without approved sources`);
  assert.equal((await page.data('results')).length, 0, `${name}: bypassing disabled button must not create outputs`);
  const file = await screenshot(name, width);
  return { route, unconfiguredBlocked: true, retryBlocked: true, processBlocked: true, screenshot: file };
}

async function main() {
  assert.equal(config.env, '', 'This smoke checks the unconfigured state and must not contact a real environment');
  fs.mkdirSync(output, { recursive: true });
  miniProgram = await automator.connect({ wsEndpoint: endpoint });
  const system = await miniProgram.systemInfo();
  await miniProgram.evaluate(() => {
    getApp().__safetySmokeAlbumCalls = 0;
    getApp().__safetySmokeAlbumOriginal = wx.saveImageToPhotosAlbum;
    wx.saveImageToPhotosAlbum = (options) => {
      getApp().__safetySmokeAlbumCalls += 1;
      if (options.fail) options.fail({ errMsg: 'saveImageToPhotosAlbum:fail smoke guard' });
    };
  });
  try {
    const pages = [];
    if (process.env.LIGHTPIC_SAFETY_HISTORY_ONLY !== '1') {
      pages.push(await inspectImport('/pages/editor/index?tool=pixelate&demo=1', 'editor', system.windowWidth));
      pages.push(await inspectImport('/pages/workflow/index?mode=batch&demo=1', 'batch', system.windowWidth));
      pages.push(await inspectImport('/pages/workflow/index?mode=variants&demo=1', 'variants', system.windowWidth));
    }
    const history = await miniProgram.reLaunch('/pages/history/index');
    await waitUntil(async () => !(await history.data('loading')), 'history loaded');
    const entries = await history.data('entries');
    let historyResult = { existingEntries: entries.length, saveChecked: false };
    if (entries.length) {
      await history.callMethod('save', { currentTarget: { dataset: { path: entries[0].path } } });
      await waitUntil(async () => !(await history.data('busy')), 'history save settles');
      assert.equal(await history.data('busy'), false, 'history save must settle');
      assert.equal(await history.data('checking'), false, 'history check must settle');
      assert.match(await history.data('checkError'), /尚未配置/, 'old history must also require content review before album save');
      historyResult = { existingEntries: entries.length, saveChecked: true, unconfiguredBlocked: true,
        screenshot: await screenshot('history', system.windowWidth) };
    }
    const albumCalls = await miniProgram.evaluate(() => getApp().__safetySmokeAlbumCalls);
    assert.equal(albumCalls, 0, 'no unreviewed content may reach the album API');
    const report = { testedAt: new Date().toISOString(), system, verification: 'Actual unconfigured client flow; no cloud API or approved-result mock', pages, history: historyResult, albumCalls };
    const reportName = process.env.LIGHTPIC_SAFETY_HISTORY_ONLY === '1' ? `content-safety-history-report-${system.windowWidth}.json` : `content-safety-report-${system.windowWidth}.json`;
    fs.writeFileSync(path.join(output, reportName), `${JSON.stringify(report, null, 2)}\n`);
    console.log(JSON.stringify({ width: system.windowWidth, unconfiguredPages: pages.length, history: historyResult.saveChecked, albumCalls }));
  } finally {
    await miniProgram.evaluate(() => {
      wx.saveImageToPhotosAlbum = getApp().__safetySmokeAlbumOriginal;
      delete getApp().__safetySmokeAlbumOriginal;
      delete getApp().__safetySmokeAlbumCalls;
    });
    await miniProgram.reLaunch('/pages/index/index');
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
}).finally(() => { if (miniProgram) miniProgram.disconnect(); });
