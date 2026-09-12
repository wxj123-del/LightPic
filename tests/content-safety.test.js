const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync(require.resolve('../miniprogram/utils/content-safety'), 'utf8');
const image = { path: '/photo.jpg', width: 1200, height: 800, size: 300000 };
function setup(options = {}) {
  let now = 1000;
  let timerId = 0;
  let sequence = 0;
  const timers = new Map();
  const calls = []; const removed = []; const uploads = []; const remoteRemoved = [];
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at <= now) { timers.delete(id); timer.fn(); }
    }
  };
  const setTimer = (fn, delay) => {
    const id = ++timerId;
    timers.set(id, { fn, at: now + delay });
    if (delay <= 1500) queueMicrotask(() => { if (timers.has(id)) advance(delay); });
    return id;
  };
  const platform = {
    cloud: {
      init: (args) => calls.push({ action: 'init', args }),
      callFunction: (args) => {
        calls.push(args.data);
        if (options.cloud) return options.cloud(args);
        const action = args.data.action;
        const result = action === 'prepare' ? { status: 'ready', taskId: `job-${++sequence}`, cloudPath: `moderation/user/job-${sequence}.jpg` }
          : action === 'submit' ? { status: 'pending' }
            : action === 'status' ? (options.verdict || { status: 'pass' })
              : { status: 'pass' };
        args.success({ result });
      },
      uploadFile: (args) => {
        uploads.push(args);
        if (options.upload) return options.upload(args);
        args.success({ fileID: `cloud://test.bucket/${args.cloudPath}` });
      },
      deleteFile: (args) => remoteRemoved.push(...args.fileList),
    },
    showModal: (args) => args.success({ confirm: options.confirm !== false }),
    createOffscreenCanvas: () => ({ width: 1, height: 1 }),
    getFileSystemManager: () => ({ unlink: ({ filePath }) => removed.push(filePath) }),
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, wx: platform, Date: { now: () => now },
    setTimeout: setTimer, clearTimeout: (id) => timers.delete(id),
    setInterval: () => ++timerId, clearInterval() {},
    require: (name) => name.includes('config') ? { env: options.env === undefined ? 'test-env' : options.env, functionName: 'imgSecCheck', cloudExpiresAt: options.cloudExpiresAt || 0 }
      : { processImages: options.process || (async () => [{ path: '/sample.jpg', size: 120000 }]) },
  });
  return { safety: module.exports, platform, calls, removed, uploads, remoteRemoved, advance };
}

test('missing cloud configuration blocks without upload or granting approval', async () => {
  const { safety, uploads } = setup({ env: '' });
  await assert.rejects(safety.checkImages([image]), { code: 'UNAVAILABLE' });
  assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
  assert.equal(uploads.length, 0);
});

test('a verified expiry stops cloud initialization and new moderation, even after prior initialization', async () => {
  const expired = setup({ cloudExpiresAt: 1000 });
  assert.equal(expired.safety.initialize(), false);
  await assert.rejects(expired.safety.checkImages([image]), { code: 'CLOUD_EXPIRED' });
  await assert.rejects(expired.safety.checkText('水印'), { code: 'CLOUD_EXPIRED' });
  assert.deepEqual(expired.calls, []);
  assert.equal(expired.uploads.length, 0);
  const active = setup({ cloudExpiresAt: 1500 });
  assert.equal(active.safety.initialize(), true);
  active.advance(500);
  await assert.rejects(active.safety.checkImages([image]), { code: 'CLOUD_EXPIRED' });
  assert.equal(active.calls.length, 1);
  assert.equal(active.uploads.length, 0);
});

test('expiry during upload blocks submission but still attempts cleanup', async () => {
  const f = setup({ cloudExpiresAt: 1500, upload: (args) => {
    f.advance(500);
    args.success({ fileID: 'cloud://test/expired.jpg' });
  } });
  await assert.rejects(f.safety.checkImages([image]), { code: 'CLOUD_EXPIRED' });
  assert.deepEqual(f.calls.map((call) => call.action), ['init', 'prepare', 'abandon']);
  assert.throws(() => f.safety.assertApproved([image]), { code: 'UNVERIFIED' });
  assert.deepEqual(f.removed, ['/sample.jpg']);
});

test('declining upload consent blocks image and watermark requests', async () => {
  const { safety, calls, uploads } = setup({ confirm: false });
  await assert.rejects(safety.checkImages([image]), { code: 'CANCELLED' });
  await assert.rejects(safety.checkText('水印'), { code: 'CANCELLED' });
  assert.equal(uploads.length, 0);
  assert.equal(calls.filter((call) => call.action !== 'init').length, 0);
});

test('a task ID only means pending; approval requires a final pass', async () => {
  const { safety, calls, uploads, removed } = setup();
  const progress = [];
  await safety.checkImages([image], { onProgress: (value) => progress.push(value) });
  safety.assertApproved([{ ...image, id: 'another-view' }]);
  assert.deepEqual(calls.map((call) => call.action), ['init', 'prepare', 'submit', 'status']);
  assert.equal(uploads.length, 1);
  assert.deepEqual(removed, ['/sample.jpg']);
  assert.equal(progress.at(-1).completed, 1);
  await safety.checkImages([image]);
  assert.equal(uploads.length, 1, 'unchanged approved source reuses the in-memory verdict');
  assert.throws(() => safety.assertApproved([{ ...image, size: 1 }]), { code: 'UNVERIFIED' });
});

for (const [status, code] of [['reject', 'REJECTED'], ['review', 'REVIEW'], ['error', 'UNAVAILABLE'], ['unknown', 'UNAVAILABLE']]) {
  test(`${status} cannot grant image approval`, async () => {
    const { safety, calls } = setup({ verdict: { status } });
    await assert.rejects(safety.checkImages([image]), { code });
    assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
    if (status !== 'unknown') assert.ok(calls.some((call) => call.action === 'abandon' && call.fileID));
  });
}

test('terminal server errors start a new task on retry', async () => {
  const options = { verdict: { status: 'error' } };
  const { safety, calls } = setup(options);
  await assert.rejects(safety.checkImages([image]));
  options.verdict = { status: 'pass' };
  await safety.checkImages([image]);
  assert.equal(calls.filter((call) => call.action === 'prepare').length, 2);
  safety.assertApproved([image]);
});

test('poll timeout stays unapproved and retry resumes the same uploaded task', async () => {
  const options = { verdict: { status: 'pending' } };
  const { safety, uploads, calls } = setup(options);
  await assert.rejects(safety.checkImages([image]), { code: 'TIMEOUT' });
  assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
  options.verdict = { status: 'pass' };
  await safety.checkImages([image]);
  assert.equal(uploads.length, 1);
  assert.equal(calls.filter((call) => call.action === 'prepare').length, 1);
  safety.assertApproved([image]);
});

test('cancelling a pending check abandons the upload and cannot approve', async () => {
  const signal = { aborted: false };
  const { safety, calls } = setup({ verdict: { status: 'pending' } });
  await assert.rejects(safety.checkImages([image], {
    signal, onProgress: ({ label }) => { if (label.includes('等待')) signal.aborted = true; },
  }), { code: 'CANCELLED' });
  assert.ok(calls.some((call) => call.action === 'abandon' && call.fileID));
  assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
});

test('late upload completion after timeout is deleted and local sample is always cleaned', async () => {
  let pendingUpload;
  const { safety, advance, remoteRemoved, removed } = setup({ upload: (args) => { pendingUpload = args; } });
  const checking = assert.rejects(safety.checkImages([image]), { code: 'TIMEOUT' });
  await new Promise(setImmediate);
  assert.ok(pendingUpload);
  advance(46000);
  await checking;
  pendingUpload.success({ fileID: 'cloud://late' });
  assert.deepEqual(remoteRemoved, ['cloud://late']);
  assert.deepEqual(removed, ['/sample.jpg']);
});

test('an expired approval cannot be asserted and must be checked again', async () => {
  const { safety, advance, uploads } = setup();
  await safety.checkImages([image]);
  advance(26 * 60 * 1000);
  assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
  await safety.checkImages([image]);
  assert.equal(uploads.length, 2);
});

test('watermark text requires a final pass; unknown, pending and review do not pass', async () => {
  for (const status of ['pass', 'review', 'pending', 'broken']) {
    const { safety } = setup({ cloud: (args) => args.success({ result: { status } }) });
    if (status === 'pass') await safety.checkText('作品');
    else await assert.rejects(safety.checkText('作品'));
  }
  const { safety, calls } = setup();
  await safety.checkText('  ');
  await assert.rejects(safety.checkText(25), { code: 'INVALID' });
  assert.equal(calls.length, 0);
});

test('oversized or cancelled samples are cleaned without uploading', async () => {
  const { safety, removed, uploads } = setup({ process: async () => [{ path: '/huge.jpg', size: 10 * 1024 * 1024 }] });
  await assert.rejects(safety.checkImages([image]), { code: 'TOO_LARGE' });
  assert.deepEqual(removed, ['/huge.jpg']);
  assert.equal(uploads.length, 0);
});
