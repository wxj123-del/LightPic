const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const calls = [];
  const approved = new Set();
  const files = {
    async checkImages() { calls.push('file-check'); },
    async checkText() { calls.push('text-length'); },
    assertReady() { calls.push('file-ready'); },
  };
  const cloud = {
    async checkImages(images) { calls.push('image-moderation'); images.forEach((image) => approved.add(image.path)); },
    async checkText() { calls.push('text-moderation'); },
    assertApproved(images) {
      calls.push('real-approval');
      if (!images.every((image) => approved.has(image.path))) fail('UNVERIFIED');
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/image-safety'), 'utf8'), {
    module,
    require: (name) => name === './local-image-check' ? files : cloud,
  });
  return { gate: module.exports, files, cloud, calls, approved };
}

const picture = { path: '/picture.png', width: 100, height: 100, size: 1000 };
const fail = (code) => { throw Object.assign(new Error(code), { code }); };

test('file validation is followed by real image and text moderation', async () => {
  const f = setup();
  await f.gate.checkImages([picture]);
  await f.gate.checkText('watermark');
  f.gate.assertReady([picture]);
  assert.deepEqual(f.calls, ['file-check', 'image-moderation', 'text-length', 'text-moderation', 'file-ready', 'real-approval']);
});

for (const code of ['CLOUD_EXPIRED', 'UNAVAILABLE', 'TIMEOUT']) {
  test(`${code} fails closed and never grants an export approval`, async () => {
    const f = setup();
    f.cloud.checkImages = async () => fail(code);
    await assert.rejects(f.gate.checkImages([picture]), { code });
    assert.throws(() => f.gate.assertReady([picture]), { code: 'UNVERIFIED' });
  });
}

for (const code of ['REJECTED', 'REVIEW', 'INVALID', 'CANCELLED']) {
  test(`${code} remains blocked`, async () => {
    const f = setup();
    f.cloud.checkImages = async () => fail(code);
    await assert.rejects(f.gate.checkImages([picture]), { code });
    assert.throws(() => f.gate.assertReady([picture]), { code: ['REJECTED', 'REVIEW'].includes(code) ? code : 'UNVERIFIED' });
  });
}

test('derived images require an approved source and a separate cloud check', async () => {
  const f = setup();
  f.cloud.checkImages = async (images) => { f.calls.push(`moderate:${images.length}`); images.forEach((image) => f.approved.add(image.path)); };
  await f.gate.checkImages([picture]);
  const result = { ...picture, path: '/result.png' };
  await f.gate.checkImages([result], { sources: [picture] });
  f.gate.assertReady([result]);
  assert.deepEqual(f.calls, ['file-check', 'moderate:1', 'file-check', 'file-ready', 'real-approval', 'moderate:1', 'file-ready', 'real-approval']);
});

test('known rejected images stay blocked when a later cloud retry is unavailable', async () => {
  const f = setup();
  f.cloud.checkImages = async () => fail('REJECTED');
  await assert.rejects(f.gate.checkImages([picture]), { code: 'REJECTED' });
  f.cloud.checkImages = async () => fail('UNAVAILABLE');
  await assert.rejects(f.gate.checkImages([picture]), { code: 'REJECTED' });
  assert.throws(() => f.gate.assertReady([picture]), { code: 'REJECTED' });
});

test('invalid local files never reach cloud moderation', async () => {
  const f = setup();
  f.files.checkImages = async () => fail('FILE_CHANGED');
  await assert.rejects(f.gate.checkImages([picture]), { code: 'FILE_CHANGED' });
  assert.equal(f.calls.includes('image-moderation'), false);
});
