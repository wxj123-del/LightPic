const test = require('node:test');
const assert = require('node:assert/strict');
const { groups, tools, toolUrl, readToolPath, chooseNextTool } = require('../miniprogram/utils/tool-directory');
const manifest = require('../miniprogram/app.json');

test('all tool routes resolve to packaged pages and only image tools accept a forwarded path', () => {
  const routes = new Set(manifest.pages.concat(manifest.subPackages.flatMap(pkg => pkg.pages.map(page => pkg.root + '/' + page))));
  const source = 'wxfile://usr/photo 1&%.png';
  assert.equal(tools.length, 25);
  for (const tool of tools) {
    const url = toolUrl(tool.id);
    assert.ok(routes.has(url.slice(1).split('?')[0]), url);
    const next = toolUrl(tool.id, source);
    if (tool.acceptsImage) assert.equal(readToolPath({ path: next.split('path=')[1] }), source, next);
    else assert.equal(next, '');
  }
  assert.equal(readToolPath({ path: '%xx' }), '');
});

test('a result can reach a tool in the overflow menu without exceeding the native limit', async t => {
  const chosen = [];
  const menus = [0, 5, 2];
  global.wx = {
    showActionSheet({ itemList, success }) {
      assert.ok(itemList.length <= 6);
      success({ tapIndex: menus.shift() });
    },
    navigateTo({ url, success }) { chosen.push(url); success(); },
  };
  t.after(() => { delete global.wx; });
  await chooseNextTool('/result.png');
  assert.deepEqual(chosen, [toolUrl('inspect', '/result.png')]);
});

test('cancelling or losing the source before selection prevents navigation', async t => {
  let active = true;
  global.wx = {
    showActionSheet({ itemList, success, fail }) {
      if (itemList.length === groups.length) return success({ tapIndex: 2 });
      if (active) { active = false; return success({ tapIndex: 0 }); }
      fail();
    },
    navigateTo() { assert.fail('must not navigate'); },
  };
  t.after(() => { delete global.wx; });
  await chooseNextTool('/result.png', () => active);
  await chooseNextTool('/result.png');
});
