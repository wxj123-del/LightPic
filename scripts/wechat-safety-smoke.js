const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');
const output = path.resolve(__dirname, '../artifacts/safety-check');
let app;

async function idle(page) {
  const until = Date.now() + 30000;
  while (Date.now() < until) {
    const data = await page.data();
    if (!data.importing && !data.busy && !data.working && !data.saving && !data.sharing && !data.checking) return data;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Safety scenario did not settle');
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  const exceptions = [];
  app.on('exception', (error) => exceptions.push(error));
  await app.evaluate(() => {
    const history = require('utils/history.js');
    const state = getApp().__reviewSmoke = { history, addHistory: history.addHistory,
      album: wx.saveImageToPhotosAlbum, share: wx.showShareImageMenu, saves: 0, shares: 0, histories: 0 };
    history.addHistory = async (images) => { state.histories++; return images; };
    wx.saveImageToPhotosAlbum = (args) => { state.saves++; args.success({}); };
    wx.showShareImageMenu = (args) => { state.shares++; args.success({}); };
    getApp().__moderationSmoke.mode = 'reject';
  });
  const report = { testedAt: new Date().toISOString(), verification: 'Simulator rejection tests. Content verdicts are simulated; no real cloud moderation or native delivery.', pages: [] };
  for (const name of ['editor', 'workflow', 'beads', 'portrait']) {
    const page = await app.reLaunch(`/pages/${name}/index`);
    await page.callMethod('useDemo');
    let data = await idle(page);
    assert.match(data.importError || data.error, /内容含违规信息/, name);
    assert.ok(!data.source && (!data.images || data.images.length === 0), `${name}: rejected imports must stay unavailable`);
    await app.screenshot({ path: path.join(output, `${name}-rejected.png`) });

    // Even an unchecked file injected into page state cannot bypass the central export guard.
    await app.evaluate(async (name) => {
      const image = await require('utils/image-engine.js').getImageInfo('/images/sample.jpg');
      getApp().__moderationSmoke.approved.clear();
      getCurrentPages().slice(-1)[0].setData(name === 'portrait' ? { result: image } : { results: [image] });
    }, name);
    const event = { currentTarget: { dataset: { index: 0 } } };
    await page.callMethod(name === 'portrait' ? 'saveResult' : 'saveResults', event);
    data = await idle(page); assert.match(data.error, /内容含违规信息/, name);
    await page.callMethod('shareResult', event);
    data = await idle(page); assert.match(data.error, /内容含违规信息/, name);
    report.pages.push({ name, importBlocked: true, uncheckedSaveBlocked: true, uncheckedShareBlocked: true });
  }
  const historyPage = await app.reLaunch('/pages/history/index');
  await idle(historyPage);
  await historyPage.setData({ entries: [{ id: 'review-test', path: '/images/sample.jpg' }], loading: false });
  const event = { currentTarget: { dataset: { path: '/images/sample.jpg' } } };
  for (const method of ['save', 'share']) {
    await historyPage.callMethod(method, event);
    const data = await idle(historyPage);
    assert.match(data.checkError, /内容含违规信息/);
    assert.equal(data.entries.length, 1);
  }
  await app.screenshot({ path: path.join(output, 'history-rejected.png') });
  report.pages.push({ name: 'history', uncheckedSaveBlocked: true, uncheckedShareBlocked: true });
  report.effects = await app.evaluate(() => {
    const state = getApp().__reviewSmoke;
    return { saves: state.saves, shares: state.shares, histories: state.histories };
  });
  assert.deepEqual(report.effects, { saves: 0, shares: 0, histories: 0 });
  assert.deepEqual(exceptions, []);
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; }).finally(async () => {
  if (!app) return;
  try {
    await app.evaluate(() => {
      const state = getApp().__reviewSmoke;
      if (!state) return;
      Object.assign(state.history, { addHistory: state.addHistory });
      wx.saveImageToPhotosAlbum = state.album; wx.showShareImageMenu = state.share;
      delete getApp().__reviewSmoke;
    });
  } finally { await app.disconnect(); }
});
