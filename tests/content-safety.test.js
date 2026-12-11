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
  const serverTransport = {
    initialize: () => true,
    call: (action, data, options) => options.request(platform.cloud.callFunction, { data: { ...data, action } }, options)
      .then(({ result }) => result),
    upload: (cloudPath, filePath, options) => options.request(platform.cloud.uploadFile, { cloudPath, filePath }, options),
    remove: async (fileID) => { remoteRemoved.push(fileID); },
  };
  const module = { exports: {} };
  vm.runInNewContext(source, {
    module, wx: platform, Date: { now: () => now },
    setTimeout: setTimer, clearTimeout: (id) => timers.delete(id),
    setInterval: () => ++timerId, clearInterval() {},
    require(name) {
      if (name.includes('config')) return { backend: options.server ? 'server' : 'cloud', env: options.env === undefined ? 'test-env' : options.env,
        functionName: 'imgSecCheck', cloudExpiresAt: options.cloudExpiresAt || 0 };
      if (name === './safety-api') return { createTransport: () => serverTransport };
      return { processImages: options.process || (async () => [{ path: '/sample.jpg', size: 120000 }]) };
    },
  });
  return { safety: module.exports, platform, calls, removed, uploads, remoteRemoved, advance, now: () => now };
}

test('missing cloud configuration blocks without upload or granting approval', async () => {
  const { safety, uploads } = setup({ env: '' });
  await assert.rejects(safety.checkImages([image]), { code: 'UNAVAILABLE' });
  assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
  assert.equal(uploads.length, 0);
});

test('quota errors remain visible to the user and never grant approval', async () => {
  for (const code of ['USER_IMAGE_QUOTA', 'USER_TEXT_QUOTA', 'GLOBAL_QUOTA']) {
    const { safety } = setup({ verdict: { status: 'error', code, message: '检测额度已用完，请稍后再试' } });
    await assert.rejects(safety.checkImages([image]), { code: 'QUOTA_EXCEEDED', message: '检测额度已用完，请稍后再试' });
    assert.throws(() => safety.assertApproved([image]), { code: 'UNVERIFIED' });
  }
});

test('rate-limited image submissions retry the same task without uploading or preparing again', async () => {
  let submissions = 0;
  const f = setup({ cloud(args) {
    const action = args.data.action;
    const result = action === 'prepare' ? { status: 'ready', taskId: 'job-one', cloudPath: 'moderation/user/job-one.jpg' }
      : action === 'submit' && ++submissions <= 2 ? { status: 'error', code: 'RATE_LIMITED', retryAfterMs: 1000 }
        : { status: 'pass' };
    args.success({ result });
  } });
  await f.safety.checkImages([image]);
  assert.equal(submissions, 3);
  assert.equal(f.calls.filter((call) => call.action === 'prepare').length, 1);
  assert.equal(f.uploads.length, 1);
  assert.ok(f.calls.filter((call) => call.action === 'submit').every((call) => call.taskId === 'job-one'));
  f.safety.assertApproved([image]);
});

test('rate-limited text waits before retrying and requires a final pass', async () => {
  let attempts = 0;
  const f = setup({ cloud(args) {
    args.success({ result: ++attempts <= 2 ? { status: 'error', code: 'RATE_LIMITED', retryAfterMs: 1500 } : { status: 'pass' } });
  } });
  await f.safety.checkText('hello');
  assert.equal(attempts, 3);
  assert.ok(f.calls.filter((call) => call.action === 'text').every((call) => call.text === 'hello'));
});

test('rate waiting is bounded and a manual retry reuses the existing image reservation', async () => {
  let busy = true;
  const f = setup({ cloud(args) {
    const result = args.data.action === 'prepare' ? { status: 'ready', taskId: 'job-one', cloudPath: 'moderation/user/job-one.jpg' }
      : busy ? { status: 'error', code: 'RATE_LIMITED', retryAfterMs: 60000 } : { status: 'pass' };
    args.success({ result });
  } });
  await assert.rejects(f.safety.checkImages([image]), { code: 'BUSY' });
  assert.throws(() => f.safety.assertApproved([image]), { code: 'UNVERIFIED' });
  assert.equal(f.calls.filter((call) => call.action === 'submit').length, 3);
  busy = false;
  await f.safety.checkImages([image]);
  assert.equal(f.calls.filter((call) => call.action === 'prepare').length, 1);
  assert.equal(f.uploads.length, 1);
  f.safety.assertApproved([image]);
});

test('cancelling rate waiting abandons the uploaded task and never retries submission', async () => {
  const signal = { aborted: false };
  const f = setup({ cloud(args) {
    args.success({ result: args.data.action === 'prepare'
      ? { status: 'ready', taskId: 'job-one', cloudPath: 'moderation/user/job-one.jpg' }
      : { status: 'error', code: 'RATE_LIMITED', retryAfterMs: 1000 } });
  } });
  await assert.rejects(f.safety.checkImages([image], { signal,
    onProgress: ({ label }) => { if (label.includes('等待')) signal.aborted = true; },
  }), { code: 'CANCELLED' });
  assert.equal(f.calls.filter((call) => call.action === 'submit').length, 1);
  assert.equal(f.calls.filter((call) => call.action === 'abandon').length, 1);
  assert.throws(() => f.safety.assertApproved([image]), { code: 'UNVERIFIED' });
});

test('a task returned to ready after another submission is throttled can be submitted again', async () => {
  let attempts = 0;
  const f = setup({ cloud(args) {
    const result = args.data.action === 'prepare' ? { status: 'ready', taskId: 'job-one', cloudPath: 'moderation/user/job-one.jpg' }
      : args.data.action === 'status' ? { status: 'ready' }
        : ++attempts === 1 ? { status: 'pending' } : { status: 'pass' };
    args.success({ result });
  } });
  await f.safety.checkImages([image]);
  assert.equal(attempts, 2);
  assert.equal(f.uploads.length, 1);
  f.safety.assertApproved([image]);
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

test('standalone detects an early WeChat verdict sooner, then backs off for slow results', async () => {
  const checks = [];
  let submittedAt;
  const f = setup({ server: true, cloud({ data, success }) {
    if (data.action === 'prepare') return success({ result: { status: 'ready', taskId: 'job-1', cloudPath: 'moderation/user/job-1.jpg' } });
    if (data.action === 'submit') {
      submittedAt = f.now();
      return success({ result: { status: 'pending' } });
    }
    checks.push(f.now() - submittedAt);
    success({ result: { status: checks.at(-1) >= 11500 ? 'pass' : 'pending' } });
  } });
  await f.safety.checkImages([image]);
  assert.equal(checks[0], 800);
  assert.ok(checks.includes(8000));
  assert.ok(checks.slice(1).some((time, i) => time - checks[i] === 1500));
  f.safety.assertApproved([image]);
});

function pendingBatch({ onAbandon, upload } = {}) {
  let sequence = 0;
  const waiting = new Map();
  const submitTimes = [];
  const f = setup({ server: true, upload, cloud({ data, success }) {
    if (data.action === 'prepare') {
      const taskId = `job-${++sequence}`;
      return success({ result: { status: 'ready', taskId, cloudPath: `moderation/user/${taskId}.jpg` } });
    }
    if (data.action === 'status') { waiting.set(data.taskId, success); return; }
    if (data.action === 'abandon' && onAbandon) return onAbandon(data.taskId, success);
    if (data.action === 'submit') submitTimes.push(f.now());
    success({ result: { status: data.action === 'submit' ? 'pending' : 'error' } });
  } });
  return { ...f, waiting, submitTimes, reply(taskId, status) {
    const success = waiting.get(taskId);
    assert.ok(success, `${taskId} should be polling for its verdict`);
    waiting.delete(taskId);
    success({ result: { status } });
  } };
}

test('standalone overlaps five pending audits with two uploads and paced submissions', async () => {
  const pendingUploads = [];
  const f = pendingBatch({ upload: (args) => pendingUploads.push(args) });
  const images = Array.from({ length: 6 }, (_, i) => ({ ...image, path: `/batch-${i}.jpg` }));
  images.push({ ...images[0] });
  const progress = [];
  const running = f.safety.checkImages(images, { onProgress: ({ completed }) => progress.push(completed) });
  await new Promise(setImmediate);
  assert.equal(pendingUploads.length, 2);
  const finishUpload = () => {
    const args = pendingUploads.shift();
    args.success({ fileID: `cloud://test.bucket/${args.cloudPath}` });
  };
  for (let i = 0; i < 5; i++) {
    finishUpload();
    await new Promise(setImmediate);
    assert.ok(pendingUploads.length <= 2);
  }
  assert.deepEqual([...f.waiting.keys()].sort(), ['job-1', 'job-2', 'job-3', 'job-4', 'job-5']);
  assert.ok(f.submitTimes.slice(1).every((time, i) => time - f.submitTimes[i] >= 1000));
  assert.throws(() => f.safety.assertApproved(images), { code: 'UNVERIFIED' });
  f.reply('job-2', 'pass');
  await new Promise(setImmediate);
  assert.equal(pendingUploads.length, 1);
  finishUpload();
  await new Promise(setImmediate);
  assert.deepEqual([...f.waiting.keys()].sort(), ['job-1', 'job-3', 'job-4', 'job-5', 'job-6']);
  for (const id of ['job-3', 'job-4', 'job-5', 'job-6']) f.reply(id, 'pass');
  assert.throws(() => f.safety.assertApproved(images), { code: 'UNVERIFIED' });
  f.reply('job-1', 'pass');
  await running;
  f.safety.assertApproved(images);
  assert.equal(f.uploads.length, 6);
  assert.equal(progress.at(-1), images.length);
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b));
});

test('a failed image audit cancels peers before they can approve or start more images', async () => {
  let finishRejectedCleanup;
  const f = pendingBatch({ onAbandon(taskId, success) {
    if (taskId === 'job-1') finishRejectedCleanup = () => success({ result: { status: 'error' } });
    else success({ result: { status: 'error' } });
  } });
  const images = Array.from({ length: 6 }, (_, i) => ({ ...image, path: `/batch-${i}.jpg` }));
  const rejected = assert.rejects(f.safety.checkImages(images), { code: 'REJECTED' });
  await new Promise(setImmediate);
  f.reply('job-1', 'reject');
  await new Promise(setImmediate);
  assert.ok(finishRejectedCleanup);
  for (const id of ['job-2', 'job-3', 'job-4', 'job-5']) f.reply(id, 'pass');
  await new Promise(setImmediate);
  assert.throws(() => f.safety.assertApproved([images[1]]), { code: 'UNVERIFIED' });
  finishRejectedCleanup();
  await rejected;
  assert.equal(f.calls.filter(({ action }) => action === 'prepare').length, 5);
  assert.deepEqual(f.calls.filter(({ action }) => action === 'abandon').map(({ taskId }) => taskId).sort(), ['job-1', 'job-2', 'job-3', 'job-4', 'job-5']);
  for (const candidate of images) assert.throws(() => f.safety.assertApproved([candidate]), { code: 'UNVERIFIED' });
});

for (const [status, code] of [['reject', 'REJECTED'], ['review', 'REVIEW'], ['error', 'UNAVAILABLE'], ['unknown', 'UNAVAILABLE']]) {
  test(`${status} cannot grant image approval`, async () => {
    const { safety, calls } = setup({ verdict: { status } });
    await assert.rejects(safety.checkImages([image]), (error) => error.code === code
      && (!['reject', 'review'].includes(status) || error.message === '内容含违规信息'));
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
    else await assert.rejects(safety.checkText('作品'), (error) => status !== 'review' || error.message === '内容含违规信息');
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
