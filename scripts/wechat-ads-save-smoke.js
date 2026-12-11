const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');

const output = path.resolve(__dirname, '../artifacts/ads-save');
let app;
const event = { currentTarget: { dataset: {} } };

async function until(check, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label}: timed out`);
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  await app.evaluate(() => {
    const state = getApp().__adSaveSmoke = { entries: [], saves: [], exceptions: [], original: {} };
    for (const name of ['getStorageSync', 'setStorageSync', 'getSetting', 'getAppAuthorizeSetting', 'saveImageToPhotosAlbum']) state.original[name] = wx[name];
    // Keep the real persistent-file code, but isolate test history from existing records.
    wx.getStorageSync = (key) => key === 'lightpic.history.v1' ? state.entries : state.original.getStorageSync(key);
    wx.setStorageSync = (key, value) => key === 'lightpic.history.v1' ? (state.entries = value) : state.original.setStorageSync(key, value);
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.getAppAuthorizeSetting = () => ({ albumAuthorized: 'authorized' });
    wx.saveImageToPhotosAlbum = (args) => {
      wx.getImageInfo({ src: args.filePath, success() { state.saves.push(args.filePath); args.success({}); }, fail: args.fail });
    };
  });
  const exceptions = [];
  app.on('exception', (error) => exceptions.push(error));
  const page = await app.reLaunch('/pages/editor/index?tool=compress');
  const save = async () => {
    await page.callMethod('saveResults', event);
    await until(async () => !(await page.data('saving')), 'album save');
  };
  await page.callMethod('useDemo');
  await until(async () => !!(await page.data('frameStyle')) && !(await page.data('importing')), 'demo import');
  await page.callMethod('process');
  await until(async () => !(await page.data('busy')), 'image generation');
  assert.equal((await page.data('results')).length, 1, await page.data('error'));
  const fixture = await app.evaluate(async () => {
    const page = getCurrentPages().slice(-1)[0];
    const source = page.data.results[0];
    // Simulator canvas tmp files are read-only; use a disposable writable copy to test actual file loss.
    const filePath = wx.env.USER_DATA_PATH + '/lightpic-save-test-' + Date.now() + '.jpg';
    await new Promise((resolve, reject) => wx.getFileSystemManager().copyFile({ srcPath: source.path, destPath: filePath, success: resolve,
      fail: (error) => reject(new Error(JSON.stringify(error))) }));
    getApp().__adSaveSmoke.fixture = filePath;
    const result = Object.assign({}, source, { path: filePath });
    await require('utils/image-safety.js').checkImages([result]);
    await require('utils/history.js').addHistory([result], 'compress');
    return result;
  });
  await page.setData({ results: [fixture] });
  try {
    await until(() => app.evaluate(() => !!getCurrentPages().slice(-1)[0].selectComponent('#pageAd')), 'ad component render');
  } catch (error) {
    const body = await page.$('.editor-body');
    console.error('Ad render diagnostic:', JSON.stringify({ route: page.path, results: await page.data('results'),
      template: body ? (await body.outerWxml()).slice(-1800) : 'editor body missing' }));
    throw error;
  }
  const snapshot = await app.evaluate(() => {
    const page = getCurrentPages().slice(-1)[0];
    const ad = page.selectComponent('#pageAd');
    if (!ad) throw new Error('Native ad component missing');
    const before = { busy: page.data.busy, saving: page.data.saving, sharing: page.data.sharing };
    ad.onError();
    return { unitId: ad.data.unitId, before, after: { busy: page.data.busy, saving: page.data.saving, sharing: page.data.sharing } };
  });
  assert.equal(snapshot.unitId, '', 'simulator must not request real advertisements');
  assert.deepEqual(snapshot.before, snapshot.after);
  await save();
  assert.equal(await page.data('error'), '');
  assert.equal((await app.evaluate(() => getApp().__adSaveSmoke.saves)).length, 1);
  console.log('Ad failure is isolated; generated image saved through the native callback substitute.');

  const backup = await app.evaluate(async () => {
    const page = getCurrentPages().slice(-1)[0];
    const image = page.data.results[0];
    const backup = await require('utils/history.js').findBackup(image);
    if (!backup) throw new Error('Persistent copy missing');
    await new Promise((resolve, reject) => wx.getFileSystemManager().unlink({ filePath: image.path, success: resolve,
      fail: (error) => reject(new Error('Unable to remove test output: ' + image.path + ' ' + JSON.stringify(error))) }));
    getApp().__adSaveSmoke.saves = [];
    return backup.path;
  });
  await save();
  assert.equal(await page.data('error'), '');
  assert.deepEqual(await app.evaluate(() => getApp().__adSaveSmoke.saves), [backup]);
  await app.evaluate(() => {
    getApp().__adSaveSmoke.saves = [];
    getApp().__moderationSmoke.approved.clear();
    getApp().__moderationSmoke.mode = 'unavailable';
  });
  await save();
  assert.equal((await page.data('results')).length, 1);
  assert.match(await page.data('error'), /重试/);
  assert.equal((await app.evaluate(() => getApp().__adSaveSmoke.saves)).length, 0);
  await app.evaluate(() => { getApp().__moderationSmoke.mode = 'pass'; });
  await save();
  assert.equal(await page.data('error'), '');
  assert.deepEqual(await app.evaluate(() => getApp().__adSaveSmoke.saves), [backup]);
  await app.screenshot({ path: path.join(output, 'backup-restored.png') });
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  const report = { testedAt: new Date().toISOString(), verification: 'Real image generation, local file checks and persistent backup recovery. Moderation and album writes are simulated; real ads are disabled in the simulator.', scenarios: ['ad failure leaves export state unchanged', 'save after ad failure', 'missing temporary file recovers from persistent history', 'moderation outage preserves results and blocks native save', 'retry after moderation recovers'], exceptions };
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log('Verified 5 ad/save recovery scenarios; no real ads or phone album writes.');
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try {
    await app.evaluate(async () => {
      const state = getApp().__adSaveSmoke;
      if (!state) return;
      try {
        if (state.fixture) await new Promise((resolve) => wx.getFileSystemManager().unlink({ filePath: state.fixture, success: resolve, fail: resolve }));
        await require('utils/history.js').clearHistory();
      }
      finally { Object.assign(wx, state.original); delete getApp().__adSaveSmoke; }
    });
  } catch (error) { console.error('Test cleanup failed:', error.message); process.exitCode = 1; }
  finally { await app.disconnect(); }
});
