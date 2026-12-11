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

function assertBlockedMessage(message, scenario, label) {
  if (scenario.violation) assert.equal(message, '内容含违规信息', label);
  else assert.match(message, scenario.pattern, label);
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
  });
  const scenarios = [
    { id: 'unavailable', pattern: /服务.*不可用|稍后重试/ },
    { id: 'timeout', pattern: /超时|重新检测/ },
    { id: 'review', violation: true },
    { id: 'reject', violation: true },
  ];
  const report = { testedAt: new Date().toISOString(), verification: 'Simulator fail-closed tests. Verdicts and outages are simulated; no real cloud moderation or native delivery.', scenarios: [] };
  for (const scenario of scenarios) {
    await app.evaluate((mode) => {
      const state = getApp().__moderationSmoke;
      state.mode = mode;
      state.approved.clear();
    }, scenario.id);
    const scenarioReport = { mode: scenario.id, pages: [] };
    for (const name of ['editor', 'workflow', 'beads', 'portrait']) {
      const page = await app.reLaunch(`/pages/${name}/index`);
      await page.callMethod('useDemo');
      let data = await idle(page);
      assertBlockedMessage(data.importError || data.error, scenario, `${scenario.id}/${name}: import`);
      assert.ok(!data.source && (!data.images || data.images.length === 0), `${scenario.id}/${name}: blocked imports must stay private`);

      const event = { currentTarget: { dataset: { index: 0 } } };
      for (const action of ['save', 'share']) {
        // Reinject before each action because some pages remove stale results after a failed save.
        await app.evaluate(async (pageName) => {
          const image = await require('utils/image-engine.js').getImageInfo('/images/sample.jpg');
          getApp().__moderationSmoke.approved.clear();
          getCurrentPages().slice(-1)[0].setData(pageName === 'portrait' ? { result: image, error: '' } : { results: [image], error: '' });
        }, name);
        await page.callMethod(action === 'save' ? (name === 'portrait' ? 'saveResult' : 'saveResults') : 'shareResult', event);
        data = await idle(page);
        assertBlockedMessage(data.error, scenario, `${scenario.id}/${name}: ${action}`);
      }
      if (scenario.id === 'reject') await app.screenshot({ path: path.join(output, `${name}-rejected.png`) });
      scenarioReport.pages.push({ name, importBlocked: true, uncheckedSaveBlocked: true, uncheckedShareBlocked: true });
    }

    const historyPage = await app.reLaunch('/pages/history/index');
    await idle(historyPage);
    await historyPage.setData({ entries: [{ id: `${scenario.id}-test`, path: '/images/sample.jpg' }], loading: false });
    const event = { currentTarget: { dataset: { path: '/images/sample.jpg' } } };
    for (const method of ['save', 'share']) {
      await historyPage.callMethod(method, event);
      const data = await idle(historyPage);
      assertBlockedMessage(data.checkError, scenario, `${scenario.id}/history: ${method}`);
      assert.equal(data.entries.length, 1);
    }
    if (scenario.id === 'reject') await app.screenshot({ path: path.join(output, 'history-rejected.png') });
    scenarioReport.pages.push({ name: 'history', uncheckedSaveBlocked: true, uncheckedShareBlocked: true });
    report.scenarios.push(scenarioReport);
  }
  report.effects = await app.evaluate(() => {
    const state = getApp().__reviewSmoke;
    return { saves: state.saves, shares: state.shares, histories: state.histories,
      moderationCalls: getApp().__moderationSmoke.calls.length };
  });
  assert.deepEqual({ saves: report.effects.saves, shares: report.effects.shares, histories: report.effects.histories }, { saves: 0, shares: 0, histories: 0 });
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
