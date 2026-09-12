const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');
const output = path.resolve(__dirname, '../artifacts/local-mode-check');
let app;

async function idle(page) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    const data = await page.data();
    if (!data.importing && !data.busy && !data.working && !data.saving && !data.sharing && !data.checking) return data;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Local processing scenario did not settle');
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  const exceptions = [];
  app.on('exception', (error) => exceptions.push(error));
  await app.evaluate(() => {
    const config = require('config/content-safety.js');
    const history = require('utils/history.js');
    const draft = require('utils/bead-draft.js');
    const moderation = getApp().__moderationSmoke;
    const state = getApp().__localModeSmoke = {
      config, expiry: config.cloudExpiresAt, history, addHistory: history.addHistory,
      draft, saveDraft: draft.saveDraft, album: wx.saveImageToPhotosAlbum, share: wx.showShareImageMenu, getSetting: wx.getSetting,
      saves: 0, shares: 0, histories: 0, drafts: 0,
    };
    config.cloudExpiresAt = Date.now() - 1;
    // Exercise the real expiry guard while the harness blocks all cloud network APIs.
    moderation.safety.checkImages = moderation.original.checkImages;
    moderation.safety.checkText = moderation.original.checkText;
    moderation.safety.assertApproved = moderation.original.assertApproved;
    history.addHistory = async (images) => { state.histories++; return images; };
    draft.saveDraft = () => { state.drafts++; };
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveImageToPhotosAlbum = (args) => { state.saves++; args.success({}); };
    wx.showShareImageMenu = (args) => { state.shares++; args.success({}); };
  });
  const report = { testedAt: new Date().toISOString(), verification: 'Simulator with a synthetic expired deadline, real local checks and Canvas. No real moderation, album writes or friend messages.', pages: [] };
  for (const name of ['editor', 'workflow', 'beads', 'portrait']) {
    const page = await app.reLaunch(`/pages/${name}/index`);
    await page.callMethod('useDemo');
    let data = await idle(page);
    assert.equal(data.localMode, true, `${name}: local import`);
    if (name === 'beads') { await page.callMethod('generate'); await idle(page); await page.callMethod('exportPattern'); }
    else if (name === 'portrait') { await page.callMethod('manualCutout'); await page.callMethod('exportResult'); }
    else await page.callMethod('process');
    data = await idle(page);
    const results = data.results || [data.result].filter(Boolean);
    assert.ok(results.length > 0, `${name}: local Canvas output (${data.error || ''})`);
    assert.equal(data.localMode, true, `${name}: local output`);
    const event = { currentTarget: { dataset: { index: 0 } } };
    await page.callMethod(name === 'portrait' ? 'saveResult' : 'saveResults', event);
    data = await idle(page);
    assert.equal(data.error, '', `${name}: local save`);
    await page.callMethod('shareResult', event);
    data = await idle(page);
    assert.equal(data.error, '', `${name}: local share`);
    assert.ok((data.results || [data.result].filter(Boolean)).length, `${name}: keep results after export`);
    const resultSelector = { editor: '#results', workflow: '#workflowResults', beads: '#beadResults', portrait: '#portraitResult' }[name];
    await app.evaluate((selector) => wx.pageScrollTo({ selector, duration: 0 }), resultSelector);
    await app.screenshot({ path: path.join(output, `${name}-local.png`) });
    report.pages.push({ name, outputs: results.length, localMode: true, saveAvailable: true, shareAvailable: true });
  }
  const historyPage = await app.reLaunch('/pages/history/index');
  await idle(historyPage);
  await historyPage.setData({ entries: [{ id: 'local-test', path: '/images/sample.jpg' }], loading: false });
  for (const method of ['save', 'share']) {
    await historyPage.callMethod(method, { currentTarget: { dataset: { path: '/images/sample.jpg' } } });
    const data = await idle(historyPage);
    assert.equal(data.checkError, '', `history: ${method}`);
    assert.equal(data.localMode, true, 'history: local mode disclosure');
  }
  report.effects = await app.evaluate(() => {
    const state = getApp().__localModeSmoke;
    return { saves: state.saves, shares: state.shares, histories: state.histories, drafts: state.drafts };
  });
  assert.equal(report.effects.saves, 5);
  assert.equal(report.effects.shares, 5);
  assert.equal(report.effects.histories, 4);
  assert.ok(report.effects.drafts > 0);
  assert.deepEqual(exceptions, []);
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try {
    await app.reLaunch('/pages/index/index');
    await app.evaluate(() => {
      const state = getApp().__localModeSmoke;
      if (!state) return;
      state.config.cloudExpiresAt = state.expiry;
      state.history.addHistory = state.addHistory;
      state.draft.saveDraft = state.saveDraft;
      wx.saveImageToPhotosAlbum = state.album;
      wx.showShareImageMenu = state.share;
      wx.getSetting = state.getSetting;
      delete getApp().__localModeSmoke;
    });
  } finally { await app.disconnect(); }
});
