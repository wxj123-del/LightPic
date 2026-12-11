const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup(name, history) {
  let definition;
  let modal;
  const calls = [];
  vm.runInNewContext(fs.readFileSync(require.resolve(`../miniprogram/pages/${name}/index`), 'utf8'), {
    Page: (page) => { definition = page; },
    require: (path) => path.includes('/history') ? history : path.includes('tool-directory') ? require('../miniprogram/utils/tool-directory') : {},
    wx: { showToast: () => calls.push('toast'), showModal: (options) => { modal = options; } },
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = function(values) {
    assert.ok(!this._gone, 'unloaded pages must not update their UI');
    Object.assign(this.data, values);
  };
  return { page, calls, confirm: () => modal.success({ confirm: true }) };
}

test('home and history ignore late reads and failures after unloading', async () => {
  for (const name of ['index', 'history']) {
    for (const fail of [false, true]) {
      let finish;
      const pending = new Promise((resolve, reject) => { finish = () => fail ? reject(new Error('read failed')) : resolve([]); });
      const { page, calls } = setup(name, { listHistory: () => pending });
      page.onShow();
      page.onUnload();
      finish();
      await new Promise(setImmediate);
      assert.deepEqual(calls, []);
    }
  }
});

test('history ignores delete confirmations and completions after unloading', async () => {
  for (const action of ['remove', 'clear']) {
    for (const confirmBeforeUnload of [false, true]) {
      let finish;
      let deletes = 0;
      const deletion = () => { deletes += 1; return new Promise((resolve) => { finish = resolve; }); };
      const { page, calls, confirm } = setup('history', { listHistory: async () => [], removeHistory: deletion, clearHistory: deletion });
      page.data.entries = [{ id: 'sample' }];
      page[action]({ currentTarget: { dataset: { id: 'sample' } } });
      const completed = confirmBeforeUnload ? confirm() : null;
      page.onUnload();
      if (confirmBeforeUnload) { finish(); await completed; }
      else await confirm();
      assert.equal(deletes, confirmBeforeUnload ? 1 : 0);
      assert.deepEqual(calls, []);
    }
  }
});
