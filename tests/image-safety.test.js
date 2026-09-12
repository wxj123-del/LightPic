const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup(options = {}) {
  const calls = [];
  let now = 1000;
  const files = {
    async checkImages() { calls.push('file-check'); },
    async checkText() { calls.push('text-length'); },
    assertReady() { calls.push('file-ready'); },
  };
  const cloud = {
    async checkImages() { calls.push('image-moderation'); },
    async checkText() { calls.push('text-moderation'); },
    assertApproved() { calls.push('real-approval'); },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/image-safety'), 'utf8'), {
    module, Date: { now: () => now }, require: (name) => name === './local-image-check' ? files
      : name.includes('config') ? { localProcessingOnUnavailable: options.enabled !== false } : cloud,
  });
  return { gate: module.exports, files, cloud, calls, advance: (ms) => { now += ms; } };
}

test('file validation and text length checks do not replace real content moderation', async () => {
  const f = setup();
  await f.gate.checkImages([{ path: '/picture.png' }]);
  await f.gate.checkText('watermark');
  f.gate.assertReady([{ path: '/picture.png' }]);
  assert.deepEqual(f.calls, ['file-check', 'image-moderation', 'text-length', 'text-moderation', 'file-ready', 'real-approval']);
});

test('invalid files are never uploaded, and files without cloud or local checks block export', async () => {
  const f = setup();
  f.files.checkImages = async () => { throw new Error('invalid file'); };
  await assert.rejects(f.gate.checkImages([]), /invalid file/);
  assert.deepEqual(f.calls, []);
  f.cloud.assertApproved = () => { throw Object.assign(new Error('pending'), { code: 'UNVERIFIED' }); };
  assert.throws(() => f.gate.assertReady([{ path: '/picture.png' }]), { code: 'UNVERIFIED' });
});

const picture = { path: '/picture.png', width: 100, height: 100, size: 1000 };
const preview = { allowLocalProcessing: true };
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

for (const code of ['CLOUD_EXPIRED', 'UNAVAILABLE', 'TIMEOUT']) {
  test(`${code} allows local save and share without granting cloud approval`, async () => {
    const f = setup();
    f.cloud.checkImages = async () => { f.calls.push('unavailable'); fail(code); };
    await assert.rejects(f.gate.checkImages([picture], { allowLocalProcessing: false }), { code });
    assert.equal(await f.gate.checkImages([picture], preview), 'local-mode');
    f.gate.assertReady([picture], preview);
    assert.equal(f.gate.assertReady([picture]), 'local-mode');
    assert.throws(() => f.gate.assertReady([picture], { allowLocalProcessing: false }), { code: 'UNVERIFIED' });
    assert.equal(await f.gate.checkImages([{ ...picture, path: '/next.png' }], preview), 'local-mode');
    assert.equal(f.calls.filter((value) => value === 'unavailable').length, 2, 'cooldown prevents repeated cloud requests');
    const delivered = [];
    const platform = {
      getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
      saveImageToPhotosAlbum: (args) => { delivered.push('save'); args.success({}); },
      showShareImageMenu: (args) => { delivered.push('share'); args.success({}); },
    };
    const media = require('./helpers/media-access')(platform, f.gate);
    let notified = 0;
    const options = { onLocalMode: () => { notified++; } };
    assert.equal(await media.saveImages([picture], options), 1);
    await media.shareImage(picture, options);
    assert.deepEqual(delivered, ['save', 'share']);
    assert.ok(notified >= 2);
    assert.equal(f.calls.includes('real-approval'), false);
  });
}

for (const code of ['REJECTED', 'REVIEW', 'INVALID', 'CANCELLED', 'UNKNOWN']) {
  test(`${code} never becomes a local fallback`, async () => {
    const f = setup();
    f.cloud.checkImages = async () => fail(code);
    f.cloud.assertApproved = () => fail('UNVERIFIED');
    await assert.rejects(f.gate.checkImages([picture], preview), { code });
    assert.throws(() => f.gate.assertReady([picture], preview), { code: ['REJECTED', 'REVIEW'].includes(code) ? code : 'UNVERIFIED' });
  });
}

test('disabled fallback and invalid local files remain blocked', async () => {
  const f = setup({ enabled: false });
  f.cloud.checkImages = async () => fail('CLOUD_EXPIRED');
  await assert.rejects(f.gate.checkImages([picture], preview), { code: 'CLOUD_EXPIRED' });
  f.files.checkImages = async () => fail('FILE_CHANGED');
  await assert.rejects(f.gate.checkImages([picture], preview), { code: 'FILE_CHANGED' });
});

test('old history files can fall back during export renewal without an in-memory cloud approval', async () => {
  const f = setup();
  f.cloud.assertApproved = () => fail('UNVERIFIED');
  f.cloud.checkImages = async () => fail('UNAVAILABLE');
  let saves = 0; let localNotices = 0;
  const media = require('./helpers/media-access')({
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } }),
    saveImageToPhotosAlbum: (args) => { saves++; args.success({}); },
  }, f.gate);
  assert.equal(await media.saveImages([picture], { onLocalMode: () => { localNotices++; } }), 1);
  assert.equal(saves, 1);
  assert.ok(localNotices > 0);
  assert.equal(f.gate.assertReady([picture]), 'local-mode');
  assert.throws(() => f.cloud.assertApproved([picture]), { code: 'UNVERIFIED' });
});

test('known risky files stay blocked during later outages and require a new real pass', async () => {
  const f = setup();
  f.cloud.checkImages = async () => fail('REJECTED');
  await assert.rejects(f.gate.checkImages([picture], preview), { code: 'REJECTED' });
  f.cloud.checkImages = async () => fail('UNAVAILABLE');
  await assert.rejects(f.gate.checkImages([picture], preview), { code: 'REJECTED' });
  assert.throws(() => f.gate.assertReady([picture], preview), { code: 'REJECTED' });
  f.advance(61000);
  f.cloud.checkImages = async () => {};
  await f.gate.checkImages([picture], preview);
  f.gate.assertReady([picture]);
});

test('only a real recheck changes the recorded mode of locally checked images and derivatives', async () => {
  const f = setup();
  f.cloud.checkImages = async () => fail('UNAVAILABLE');
  await f.gate.checkImages([picture], preview);
  f.advance(61000);
  f.cloud.checkImages = async () => { f.calls.push('recovered'); };
  assert.equal(f.gate.assertReady([picture]), 'local-mode');
  const result = { ...picture, path: '/result.png' };
  assert.equal(await f.gate.checkImages([result], { ...preview, sources: [picture] }), 'local-mode');
  assert.equal(f.calls.includes('recovered'), false);
  assert.equal(f.gate.assertReady([result]), 'local-mode');
  await f.gate.checkImages([picture], preview);
  assert.equal(f.gate.assertReady([picture]), 'cloud');
  await f.gate.checkImages([result], { ...preview, sources: [picture] });
  assert.equal(f.gate.assertReady([result]), 'cloud');
  assert.equal(await f.gate.checkImages([result], { ...preview, sources: [picture], localText: true }), 'local-mode');
  assert.equal(f.gate.assertReady([result]), 'local-mode');
});

test('text falls back only on service failure, and cancellation during failure cannot admit an image', async () => {
  const f = setup();
  f.cloud.checkText = async () => fail('REJECTED');
  await assert.rejects(f.gate.checkText('文字', preview), { code: 'REJECTED' });
  f.cloud.checkText = async () => fail('UNAVAILABLE');
  assert.equal(await f.gate.checkText('文字', preview), 'local-mode');
  f.advance(61000);
  const signal = { aborted: false };
  f.cloud.checkImages = async () => { signal.aborted = true; fail('UNAVAILABLE'); };
  f.cloud.assertApproved = () => fail('UNVERIFIED');
  await assert.rejects(f.gate.checkImages([picture], { ...preview, signal }), { code: 'CANCELLED' });
  assert.throws(() => f.gate.assertReady([picture], preview), { code: 'UNVERIFIED' });
});
