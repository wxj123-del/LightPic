const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const automator = require('./helpers/ui-automator');

const output = path.resolve(__dirname, '../artifacts/layout');
const quick = process.env.LIGHTPIC_LAYOUT_QUICK === '1';
let app;
const evidence = [];
const exceptions = [];

async function until(check, label) {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`${label}: timed out`);
}

async function capture(name) {
  const system = await app.systemInfo();
  const page = await app.currentPage();
  await page.waitFor(200);
  const bounds = await app.evaluate(() => new Promise((resolve) => {
    const pages = getCurrentPages();
    const current = pages[pages.length - 1];
    const selectors = '.home-page,.search-field,.tool,.more-tool,.brand-name,.recent-preview,.empty-state,.empty-recent,.stage,.settings,.field-line,.bottom-bar,.export-button,.segments,.dimensions,.swatches,.workflow-empty,.preset-row,.variant-row,.variant-sheet,.sheet-heading,.history-summary,.history-item,.entry-content,.entry-actions,.icon-actions,.import-section,.choose-empty,.view-toolbar,.edit-toolbar,.backgrounds,.background-row,.result-section,.results-section,.result-grid,.result-actions';
    current.createSelectorQuery().selectAll(selectors).boundingClientRect(resolve).exec();
  }));
  for (const box of bounds) {
    if (!box.width || !box.height) continue;
    assert.ok(box.left >= -1 && box.right <= system.windowWidth + 1,
      `${name}: ${JSON.stringify(box)} exceeds width ${system.windowWidth}`);
  }
  const file = `${system.windowWidth}-${name}.png`;
  await app.screenshot({ path: path.join(output, file) });
  evidence.push({ name, width: system.windowWidth, height: system.windowHeight, file, checkedElements: bounds.length });
  console.log(`${system.windowWidth}px ${name}: ${bounds.length} bounds checked`);
}

async function main() {
  fs.mkdirSync(output, { recursive: true });
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  await app.evaluate(() => {
    const history = require('utils/history.js');
    const draft = require('utils/bead-draft.js');
    getApp().__layoutSmoke = { history, draft, addHistory: history.addHistory, saveDraft: draft.saveDraft };
    history.addHistory = async (images) => images;
    draft.saveDraft = () => {};
  });
  app.on('exception', (error) => exceptions.push(error));
  const home = await app.reLaunch('/pages/index/index');
  await until(async () => !(await home.data('historyLoading')), 'history load');
  await capture('home');
  await home.setData({ recent: [], historyError: '' });
  await capture('home-empty');
  await home.setData({ historyError: '读取记录失败' });
  await capture('home-retry');
  await home.callMethod('refreshRecent');
  assert.equal(await home.data('historyError'), '');
  const search = await home.$('.tool-search');
  await search.input('拼图');
  await until(async () => (await home.data('filteredTools')).some((tool) => tool.id === 'collage'), 'tool search');
  assert.equal((await home.data('filteredTools'))[0].id, 'collage');
  await capture('search');
  await search.input('不存在的工具');
  await until(async () => (await home.data('query')) === '不存在的工具', 'empty search');
  assert.equal((await home.data('filteredTools')).length, 0);
  await capture('search-empty');
  await (await home.$('.clear-search')).tap();
  await until(async () => (await home.data('query')) === '', 'clear search');
  assert.equal(await home.data('query'), '');

  for (const name of ['editor', 'workflow', 'beads', 'portrait', 'history']) {
    const page = await app.reLaunch(`/pages/${name}/index`);
    if (name === 'history') {
      await until(async () => !(await page.data('loading')), 'history ready');
      await page.setData({ entries: [], totalSize: '0 KB' });
      await capture('history-empty');
      await page.setData({ loadError: '读取记录失败，请重试' });
      await capture('history-retry');
      await page.callMethod('refresh');
      assert.equal(await page.data('loadError'), '');
    } else await capture(`${name}-empty`);
  }

  let editor = await app.reLaunch('/pages/editor/index?tool=compress&demo=1');
  await until(async () => !!(await editor.data('frameStyle')), 'editor import');
  await capture('editor');
  await editor.callMethod('setTool', 'watermark');
  await capture('watermark');
  await editor.callMethod('setTool', 'resize');
  await capture('resize');
  await editor.callMethod('setTool', 'crop');
  await capture('crop');
  if (!quick) {
    await editor.callMethod('process');
    await until(async () => !(await editor.data('busy')) && (await editor.data('results')).length > 0, 'crop export');
    await app.callWxMethod('pageScrollTo', { selector: '#results', duration: 0 });
    await capture('result');
  }

  const workflow = await app.reLaunch('/pages/workflow/index?mode=batch');
  await workflow.callMethod('useDemo');
  await until(async () => (await workflow.data('images')).length > 0, 'workflow import');
  await capture('batch');
  await app.pageScrollTo(500);
  await capture('batch-settings');
  await workflow.callMethod('switchMode', { currentTarget: { dataset: { mode: 'variants' } } });
  await app.pageScrollTo(0);
  await capture('variants');
  await workflow.callMethod('editVariant', { currentTarget: { dataset: { index: 0 } } });
  await capture('variant-sheet');
  await workflow.callMethod('closeDraft');

  const beads = await app.reLaunch('/pages/beads/index');
  await beads.callMethod('useDemo');
  await until(async () => !!(await beads.data('source')), 'beads import');
  if (!quick) {
    await beads.callMethod('setSize', { currentTarget: { dataset: { size: 32 } } });
    await beads.callMethod('generate');
    await until(async () => !!(await beads.data('hasPattern')), 'beads generation');
  }
  await capture('beads');

  const portrait = await app.reLaunch('/pages/portrait/index');
  await portrait.callMethod('useDemo');
  await until(async () => !!(await portrait.data('source')), 'portrait import');
  await capture('portrait');
  if (!quick) {
    await portrait.callMethod('manualCutout');
    await until(async () => !!(await portrait.data('hasMask')), 'manual cutout');
    await app.pageScrollTo(350);
    await capture('portrait-controls');
  }
  await app.reLaunch('/pages/history/index');
  await capture('history');
  const finalHome = await app.reLaunch('/pages/index/index');
  await until(async () => !(await finalHome.data('historyLoading')), 'recent ready');
  const edit = await finalHome.$('.recent-edit');
  if (edit) {
    await edit.tap();
    await until(async () => (await app.currentPage()).path === 'pages/editor/index', 'recent editor navigation');
    const continued = await app.currentPage();
    assert.equal(continued.path, 'pages/editor/index');
    await until(async () => !!(await continued.data('active')), 'recent continue editing');
    await capture('recent-edit');
  }
  await app.reLaunch('/pages/index/index');
  const system = await app.systemInfo();
  fs.writeFileSync(path.join(output, `report-${system.windowWidth}.json`), JSON.stringify({ system, evidence, exceptions }, null, 2));
  assert.equal(exceptions.length, 0, 'unexpected mini-program runtime errors');
  console.log(`Verified ${evidence.length} states at ${system.windowWidth}px`);
}

main().catch((error) => { console.error(error.stack); process.exitCode = 1; })
  .finally(async () => {
    if (!app) return;
    try {
      await app.reLaunch('/pages/index/index');
      await app.evaluate(() => {
        const state = getApp().__layoutSmoke;
        if (!state) return;
        state.history.addHistory = state.addHistory;
        state.draft.saveDraft = state.saveDraft;
        delete getApp().__layoutSmoke;
      });
    } finally { await app.disconnect(); }
  });
