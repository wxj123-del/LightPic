const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const loadMedia = require('./helpers/media-access');

function setup(check) {
  const image = { path: '/history.jpg', width: 600, height: 400, size: 9000 };
  const calls = [];
  const wx = {
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
    saveImageToPhotosAlbum: (args) => { calls.push('save'); args.success(); },
    showToast() {},
  };
  const media = loadMedia(wx);
  let definition;
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/history/index'), 'utf8'), {
    Page: (page) => { definition = page; },
    require: (name) => name.includes('media-access') ? media : name.includes('image-safety') ? {
      checkImages: async (...args) => { calls.push('check'); if (check) await check(...args); },
      assertReady: () => calls.push('approved'),
    } : name.includes('image-engine') ? { getImageInfo: async () => image } : {},
    wx,
  });
  const page = Object.assign({}, definition, { data: { ...structuredClone(definition.data), entries: [image] } });
  page.setData = function(values) { assert.ok(!this._gone, 'unloaded page must not receive UI updates'); Object.assign(this.data, values); };
  return { page, calls, wx, event: { currentTarget: { dataset: { path: image.path } } } };
}

test('history save checks the real file before album access', async () => {
  const { page, calls, event } = setup();
  await page.save(event);
  assert.deepEqual(calls, ['check', 'approved', 'approved', 'save']);
  assert.equal(page.data.busy, false);
});

test('history shares the checked file without saving and keeps the entry after cancellation', async () => {
  const { page, wx, calls, event } = setup();
  wx.showShareImageMenu = (args) => { calls.push(args.path); args.fail({ errMsg: 'showShareImageMenu:fail cancel' }); };
  await page.share(event);
  assert.deepEqual(calls, ['check', 'approved', '/history.jpg']);
  assert.equal(page.data.entries.length, 1); assert.equal(page.data.busy, false);
  assert.equal(page.data.checkError, '');
});

test('history rejection keeps the album untouched and shows only the generic violation message', async () => {
  const { page, calls, event } = setup(async () => { throw Object.assign(new Error('内容含违规信息'), { code: 'REJECTED' }); });
  await page.save(event);
  assert.deepEqual(calls, ['check']);
  assert.equal(page.data.checkError, '内容含违规信息');
  assert.equal(page.data.checking, false);
});

test('history save and share stay closed when moderation is unavailable or times out', async () => {
  for (const code of ['UNAVAILABLE', 'TIMEOUT']) {
    for (const action of ['save', 'share']) {
      const message = code === 'TIMEOUT' ? '内容检测超时，请重新检测' : '内容检测服务暂不可用，请稍后重试';
      const { page, calls, event, wx } = setup(async () => { throw Object.assign(new Error(message), { code }); });
      wx.showShareImageMenu = () => calls.push('share');
      await page[action](event);
      assert.deepEqual(calls, ['check']);
      assert.equal(page.data.checkError, message);
    }
  }
});

test('leaving history during review aborts and does not save or update the page', async () => {
  let release;
  let signal;
  const { page, calls, event } = setup(async (_, options) => { signal = options.signal; await new Promise((resolve) => { release = resolve; }); });
  const saving = page.save(event);
  await new Promise(setImmediate);
  page.onUnload();
  assert.equal(signal.aborted, true);
  release(); await saving;
  assert.deepEqual(calls, ['check']);
});

test('history permission recovery saves after settings without losing the entry', async () => {
  const { page, wx, calls, event } = setup();
  wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': false } });
  wx.showModal = (args) => args.success({ confirm: true });
  wx.openSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
  await page.save(event);
  assert.equal(page.data.busy, false);
  assert.equal(page.data.entries.length, 1);
  assert.equal(calls.filter((call) => call === 'save').length, 1);
  assert.equal(page.data.checkError, '');
});
