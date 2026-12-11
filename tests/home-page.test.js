const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const directory = require('../miniprogram/utils/tool-directory');

function setup(name = 'index', listHistory = async () => []) {
  let definition;
  const routes = [];
  vm.runInNewContext(fs.readFileSync(require.resolve(`../miniprogram/pages/${name}/index`), 'utf8'), {
    Page: (page) => { definition = page; },
    require: (path) => path.includes('/history') ? { listHistory } : directory,
    wx: { navigateTo: ({ url }) => routes.push(url) },
  });
  const page = { ...definition, data: structuredClone(definition.data) };
  page.setData = (values) => Object.assign(page.data, values);
  return { page, routes };
}

const input = (value) => ({ detail: { value } });
const tap = (tool) => ({ currentTarget: { dataset: { tool } } });

test('home searches all tools by names and keywords, including case and multiple terms', () => {
  const { page } = setup();
  for (const [query, expected] of [
    ['拼图', ['collage']], ['透明', ['round','portrait']], ['png', ['convert']],
    ['JPG', ['compress', 'convert']], ['批量 预设', ['batch']],
    ['GIF', ['motion']], ['视频', ['motion']],
    ['箭头', ['annotate']], ['聊天 去重', ['stitch']], ['六寸 打印', ['idprint']],
    ['自动修图', ['adjust']], ['去水印', ['repair']],
    ['不存在的工具', []],
  ]) {
    page.searchTools(input(query));
    assert.deepEqual(Array.from(page.data.filteredTools, (tool) => tool.id), expected);
  }
  page.clearSearch();
  assert.equal(page.data.query, '');
  assert.equal(page.data.filteredTools.length, 0);
  page.searchTools(input('   '));
  assert.equal(page.data.query, '');
});

test('home routes all 25 tools correctly and rejects unknown IDs', () => {
  const { page, routes } = setup();
  const seen = new Set();
  for (const group of page.data.groups) {
    page.selectGroup({ currentTarget: { dataset: { group: group.id } } });
    assert.equal(page.data.group, group.id);
    for (const tool of page.data.tools) {
      assert.ok(!seen.has(tool.id));
      seen.add(tool.id);
      page.openTool(tap(tool.id));
    }
  }
  assert.equal(routes.length, 25);
  assert.ok(routes.includes('/pages/editor/index?tool=redact&effect=repair'));
  for (const tool of ['annotate', 'stitch']) assert.ok(routes.includes('/packages/screenshots/pages/' + tool + '/index'));
  assert.ok(routes.includes('/pages/portrait/index?mode=idprint'));
  assert.ok(routes.includes('/pages/editor/index?tool=crop'));
  assert.ok(routes.includes('/pages/workflow/index?mode=batch'));
  assert.ok(routes.includes('/pages/workflow/index?mode=variants'));
  assert.ok(routes.includes('/pages/beads/index'));
  assert.ok(routes.includes('/pages/portrait/index'));
  assert.ok(routes.includes('/pages/motion/index'));
  assert.ok(routes.includes('/packages/documents/pages/pdf/index'));
  assert.ok(routes.includes('/pages/qrcode/index'));
  assert.ok(routes.includes('/pages/inspect/index'));
  page.openTool(tap('../unknown'));
  assert.equal(routes.length, 25);
  page.startEditing();
  assert.equal(routes.at(-1), '/pages/editor/index?tool=compress&pick=1');
});

test('home search spans all categories and returns to the selected category', () => {
  const { page } = setup();
  page.selectGroup({ currentTarget: { dataset: { group: 'people' } } });
  page.searchTools(input('箭头'));
  assert.equal(page.data.filteredTools[0].id, 'annotate');
  page.clearSearch();
  assert.equal(page.data.group, 'people');
  assert.deepEqual(Array.from(page.data.tools, tool => tool.id), ['portrait', 'photo', 'idprint']);
});

test('recent editing accepts only a current record and encodes the local path', () => {
  const { page, routes } = setup();
  const path = 'wxfile://usr/history/a file&1.png';
  page.data.recent = [{ id: 'valid', path }];
  page.editRecent({ currentTarget: { dataset: { id: 'missing' } } });
  assert.equal(routes.length, 0);
  page.editRecent({ currentTarget: { dataset: { id: 'valid' } } });
  assert.equal(routes[0], '/pages/editor/index?tool=compress&path=' + encodeURIComponent(path));
});

test('home and history expose failed reads and recover on retry without losing existing records', async () => {
  for (const name of ['index', 'history']) {
    let fails = false;
    const entries = [{ id: 'existing', size: 1024 }];
    const { page } = setup(name, async () => {
      if (fails) throw new Error('storage unavailable');
      return entries;
    });
    const refresh = () => name === 'index' ? page.refreshRecent() : page.refresh();
    const errorKey = name === 'index' ? 'historyError' : 'loadError';
    const loadingKey = name === 'index' ? 'historyLoading' : 'loading';
    const recordsKey = name === 'index' ? 'recent' : 'entries';
    await refresh();
    fails = true;
    await refresh();
    assert.ok(page.data[errorKey]);
    assert.equal(page.data[loadingKey], false);
    assert.equal(page.data[recordsKey][0].id, 'existing');
    fails = false;
    await refresh();
    assert.equal(page.data[errorKey], '');
    assert.equal(page.data[loadingKey], false);
  }
});
