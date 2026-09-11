const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../miniprogram/utils/local-image-check'), 'utf8');
const photo = { path: '/photo.jpg', width: 1200, height: 800, size: 300000 };
function setup(read = async (path) => ({ ...photo, path })) {
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module,
    wx: new Proxy({}, { get() { throw new Error('Local validation must not call cloud, network or consent APIs'); } }),
    require: (name) => { assert.equal(name, './image-engine'); return { getImageInfo: read }; },
  });
  return module.exports;
}

test('local checks inspect the file and report usability without cloud calls or a compliance verdict', async () => {
  const calls = [];
  const check = setup(async (path) => { calls.push(path); return { ...photo }; });
  assert.throws(() => check.assertReady([photo]), { code: 'NOT_CHECKED' });
  const progress = [];
  assert.equal(await check.checkImages([photo], { onProgress: (value) => progress.push(value) }), undefined);
  check.assertReady([photo]);
  assert.deepEqual(calls, ['/photo.jpg']);
  assert.equal(progress.at(-1).completed, 1);
  assert.match(progress.at(-1).label, /图片检查完成/);
  assert.ok(progress.every((value) => !/合规|安全|审核/.test(value.label)));
});

test('local checks reject missing, corrupt, changed, oversized and invalid image metadata', async () => {
  const check = setup();
  for (const image of [null, { ...photo, size: 0 }, { ...photo, width: NaN }, { ...photo, height: -1 },
    { ...photo, size: 51 * 1024 * 1024 }, { ...photo, width: 20000, height: 20000 }]) {
    await assert.rejects(check.checkImages([image]));
  }
  const changed = setup(async () => ({ ...photo, size: 12 }));
  await assert.rejects(changed.checkImages([photo]), { code: 'FILE_CHANGED' });
  assert.throws(() => changed.assertReady([photo]), { code: 'NOT_CHECKED' });
  const broken = setup(async () => { throw new Error('Cannot decode image'); });
  await assert.rejects(broken.checkImages([photo]), /Cannot decode/);
});

test('cancelled or partially failed batches never mark the batch ready', async () => {
  const signal = { aborted: false };
  const check = setup();
  await assert.rejects(check.checkImages([photo], { signal, onProgress: (p) => { if (p.completed) signal.aborted = true; } }), { code: 'CANCELLED' });
  assert.throws(() => check.assertReady([photo]), { code: 'NOT_CHECKED' });
  const second = { ...photo, path: '/broken.jpg' };
  const batch = setup(async (path) => { if (path === second.path) throw new Error('Unreadable'); return photo; });
  await assert.rejects(batch.checkImages([photo, second]));
  assert.throws(() => batch.assertReady([photo]), { code: 'NOT_CHECKED' });
});

test('local watermark checks enforce length and cancellation without classifying text', async () => {
  const check = setup();
  await check.checkText('我的照片');
  await check.checkText('图'.repeat(100));
  await assert.rejects(check.checkText('图'.repeat(101)), { code: 'INVALID_TEXT' });
  await assert.rejects(check.checkText(123), { code: 'INVALID_TEXT' });
  await assert.rejects(check.checkText('水印', { signal: { aborted: true } }), { code: 'CANCELLED' });
});
