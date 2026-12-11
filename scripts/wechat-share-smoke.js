const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');

const output = path.resolve(__dirname, '../artifacts/share-check');
let app;
async function until(check, label) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${label} timed out`);
}
async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  const exceptions = [];
  app.on('exception', (error) => exceptions.push(error));
  await app.evaluate(() => {
    const history = require('utils/history.js');
    const state = getApp().__shareSmoke = {
      history, addHistory: history.addHistory, apis: {}, calls: [], saves: 0, mode: 'success', network: [],
    };
    for (const key of ['showShareImageMenu', 'getSetting', 'saveImageToPhotosAlbum', 'request', 'uploadFile', 'downloadFile', 'connectSocket']) state.apis[key] = wx[key];
    state.nativeSupported = typeof wx.showShareImageMenu === 'function' && wx.canIUse('showShareImageMenu');
    history.addHistory = async (results) => results;
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (args) => { state.saves += 1; args.success({}); };
    for (const key of ['request', 'uploadFile', 'downloadFile', 'connectSocket']) {
      wx[key] = () => { state.network.push(key); throw new Error('Unexpected network call'); };
    }
    wx.showShareImageMenu = (args) => {
      state.calls.push({ path: args.path, entrancePath: args.entrancePath });
      wx.getImageInfo({ src: args.path, success: () => {
        if (state.mode === 'cancel') args.fail({ errMsg: 'showShareImageMenu:fail cancel' });
        else if (state.mode === 'fail') args.fail({ errMsg: 'showShareImageMenu:fail unavailable' });
        else args.success({});
      }, fail: args.fail });
    };
  });
  const system = await app.systemInfo();
  const report = { testedAt: new Date().toISOString(), system, verification: 'Real Canvas outputs and local file checks. Content moderation, share menu, album writes and history persistence simulated; no recipients selected or messages sent.', pages: {} };
  for (const name of ['editor', 'workflow', 'history']) {
    const route = name === 'editor' ? '/pages/editor/index?tool=grid&demo=1' : name === 'workflow' ? '/pages/workflow/index?mode=variants&demo=1' : '/pages/history/index';
    const page = await app.reLaunch(route);
    let selected;
    let selector;
    if (name === 'history') {
      await until(async () => !(await page.data('loading')), 'history load');
      await page.setData({ entries: [{ id: 'share-smoke', path: '/images/sample.jpg', label: '示例图片', width: 1200, height: 800, format: 'JPG', sizeText: '233 KB', dateText: '本地记录' }] });
      await page.callMethod('updateView');
      selected = '/images/sample.jpg'; selector = '.icon-actions .action-icon';
    } else {
      await until(async () => !(await page.data('importing')) && (await page.data('images')).length === 1, `${name} import`);
      await page.callMethod('process');
      await until(async () => !(await page.data('busy')) && (await page.data('results')).length > 1, `${name} generation`);
      selected = (await page.data('results'))[1].path;
      selector = '.share-result[data-index="1"]';
    }
    const errorKey = name === 'history' ? 'checkError' : 'error';
    const busyKey = name === 'history' ? 'busy' : 'sharing';
    const count = (await page.data(name === 'history' ? 'entries' : 'results')).length;
    for (const mode of ['cancel', 'success', 'fail']) {
      await app.evaluate((value) => { getApp().__shareSmoke.mode = value; }, mode);
      if (mode === 'success') {
        const event = { currentTarget: { dataset: name === 'history' ? { path: selected } : { index: 1 } } };
        await page.callMethod(name === 'history' ? 'save' : 'saveResults', event);
        assert.equal(await page.data(errorKey), '');
        await app.screenshot({ path: path.join(output, `${name}-${system.windowWidth}.png`) });
      }
      const button = await page.$(selector);
      assert.ok(button, `${name} share button exists`);
      const previousCalls = await app.evaluate(() => getApp().__shareSmoke.calls.length);
      await button.tap();
      await until(async () => (await app.evaluate(() => getApp().__shareSmoke.calls.length)) > previousCalls || !!(await page.data(errorKey)), `${name} share invocation`);
      await until(async () => !(await page.data(busyKey)), `${name} sharing`);
      const called = await app.evaluate(() => getApp().__shareSmoke.calls.slice(-1)[0]);
      assert.ok(called, `${name}: ${await page.data(errorKey)}`);
      assert.equal(called.path, selected, 'share the selected generated image');
      assert.equal(called.entrancePath, 'pages/index/index', 'never embed local file paths in the shared app entrance');
      const error = await page.data(errorKey);
      if (mode === 'fail') assert.match(error, /无法打开图片分享/);
      else assert.equal(error, '');
      assert.equal((await page.data(name === 'history' ? 'entries' : 'results')).length, count);
    }
    report.pages[name] = { results: count, shareBeforeSave: true, shareAfterSave: true, cancelPreservesImage: true, failurePreservesImage: true };
    console.log(`${name}: image share before/after save, cancel and failure verified`);
  }
  Object.assign(report, await app.evaluate(() => {
    const state = getApp().__shareSmoke;
    return { menuCalls: state.calls.length, albumCalls: state.saves, networkCalls: state.network, nativeSupported: state.nativeSupported };
  }));
  assert.equal(report.nativeSupported, true);
  assert.deepEqual(report.networkCalls, []);
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  report.exceptions = exceptions;
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try {
    await app.evaluate(() => {
      const state = getApp().__shareSmoke;
      if (!state) return;
      Object.assign(wx, state.apis);
      state.history.addHistory = state.addHistory;
      delete getApp().__shareSmoke;
    });
    await app.reLaunch('/pages/index/index');
  } catch (error) { console.error('Cleanup failed; recompile before manual testing:', error.message); process.exitCode = 1; }
  finally { await app.disconnect(); }
});
