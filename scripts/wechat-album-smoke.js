const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('miniprogram-automator');

const output = path.resolve(__dirname, '../artifacts/album-check');
let app;
async function until(check) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Album scenario timed out');
}
async function restore() {
  await app.evaluate(() => {
    const state = getApp().__albumSmoke;
    if (!state) return;
    Object.assign(state.safety, state.originalSafety);
    Object.assign(state.history, state.originalHistory);
    Object.assign(wx, state.originalApis);
    delete getApp().__albumSmoke;
  });
}
async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  await restore();
  const exceptions = [];
  app.on('exception', (error) => exceptions.push(error));
  await app.evaluate(() => {
    const safety = require('utils/content-safety.js');
    const history = require('utils/history.js');
    const state = getApp().__albumSmoke = {
      safety, history, originalSafety: { ...safety }, originalHistory: { ...history }, originalApis: {},
    };
    for (const method of ['getSetting', 'getPrivacySetting', 'getAppAuthorizeSetting', 'showModal', 'openSetting', 'openAppAuthorizeSetting', 'saveImageToPhotosAlbum']) state.originalApis[method] = wx[method];
    safety.checkImages = async () => {};
    safety.checkText = async () => {};
    safety.assertApproved = () => {};
    history.addHistory = async (images) => images;
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': state.album } });
    wx.getPrivacySetting = (args) => args.success({ needAuthorization: state.privacyDenied });
    wx.getAppAuthorizeSetting = () => ({ albumAuthorized: state.system });
    wx.showModal = (args) => { state.prompts += 1; args.success({ confirm: state.allow }); };
    wx.openSetting = (args) => { state.miniSettings += 1; state.album = true; args.success({ authSetting: { 'scope.writePhotosAlbum': true } }); };
    wx.openAppAuthorizeSetting = (args) => { state.systemSettings += 1; state.system = 'authorized'; args.success({}); };
    wx.saveImageToPhotosAlbum = (args) => {
      if (state.privacyDenied) { args.fail({ errno: 104, errMsg: 'privacy authorization denied' }); return; }
      if (state.nativeDenied) { state.nativeDenied = false; state.album = false; args.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' }); return; }
      wx.getImageInfo({ src: args.filePath, success: () => { state.saves += 1; args.success({}); }, fail: args.fail });
    };
  });
  const report = { testedAt: new Date().toISOString(), verification: 'Simulator with explicit review and permission API substitutes; no real album writes or cloud uploads', pages: {} };
  for (const name of ['editor', 'workflow', 'history']) {
    const page = await app.reLaunch(`/pages/${name}/index`);
    if (name === 'history') {
      await until(async () => !(await page.data('loading')));
      await page.setData({ entries: [{ id: 'album-smoke', path: '/images/sample.jpg', label: '示例图片', size: 238034 }], loading: false });
    } else {
      await page.callMethod('useDemo');
      await until(async () => (await page.data('images')).length === 1 && !(await page.data('importing')));
      await page.callMethod('process');
      await until(async () => !(await page.data('busy')) && (await page.data('results')).length > 0);
    }
    const event = { currentTarget: { dataset: name === 'history' ? { path: '/images/sample.jpg' } : { index: 0 } } };
    const states = [];
    for (const scenario of ['denied', 'allow', 'system', 'privacy', 'native-denial']) {
      await app.evaluate((scenario) => {
        Object.assign(getApp().__albumSmoke, {
          album: ['denied', 'allow'].includes(scenario) ? false : scenario === 'native-denial' ? undefined : true,
          system: scenario === 'system' ? 'denied' : 'authorized', allow: scenario !== 'denied',
          privacyDenied: scenario === 'privacy', nativeDenied: scenario === 'native-denial',
          saves: 0, prompts: 0, miniSettings: 0, systemSettings: 0,
        });
      }, scenario);
      await page.callMethod(name === 'history' ? 'save' : 'saveResults', event);
      await until(async () => !(await page.data(name === 'history' ? 'busy' : 'saving')));
      const data = await page.data();
      const status = await app.evaluate(() => {
        const state = getApp().__albumSmoke;
        return { saves: state.saves, prompts: state.prompts, miniSettings: state.miniSettings, systemSettings: state.systemSettings };
      });
      assert.equal((name === 'history' ? data.entries : data.results).length, 1, 'permission failure must retain the image');
      const error = name === 'history' ? data.checkError : data.error;
      if (scenario === 'denied' || scenario === 'privacy') {
        assert.equal(status.saves, 0);
        assert.match(error, scenario === 'denied' ? /权限未开启/ : /隐私/);
        if (name === 'editor') await app.screenshot({ path: path.join(output, `${name}-${scenario}.png`) });
      } else {
        assert.equal(status.saves, 1);
        assert.equal(error, '');
        assert.equal(scenario === 'system' ? status.systemSettings : status.miniSettings, 1);
      }
      states.push({ scenario, ...status });
    }
    report.pages[name] = states;
    console.log(`${name}: five album scenarios verified`);
  }
  assert.equal(exceptions.length, 0, JSON.stringify(exceptions));
  report.exceptions = exceptions;
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
}
main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try { await restore(); await app.reLaunch('/pages/index/index'); }
  catch (error) { console.error('Recompile before manual testing; cleanup failed:', error.message); process.exitCode = 1; }
  finally { app.disconnect(); }
});
