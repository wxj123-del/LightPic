const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const state = { calls: [], configured: true, verdict: 'pass', expired: false, digest: 'a'.repeat(32), size: 2000 };
  const module = { exports: {} };
  const fail = (message, code) => Object.assign(new Error(message), { code });
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/motion-safety'), 'utf8'), {
    module, require: (path) => {
      if (path === './image-safety') return {
        async checkImages(images, options) {
          state.calls.push(images.length);
          if (state.verdict !== 'pass') throw fail('blocked', state.verdict);
          state.expired = false;
          if (state.afterCheck) state.afterCheck();
          if (options.onProgress) options.onProgress({ completed: images.length });
        },
        assertReady() { if (state.expired) throw fail('expired', 'UNVERIFIED'); },
      };
      if (path === './content-safety') return { initialize: () => state.configured };
      if (path === './motion-engine') return { fileInfo: async () => ({ size: state.size, digest: state.digest }) };
      return { LIMITS: { frames: 150 }, failure: fail };
    },
  });
  const frames = Array.from({ length: 150 }, (_, i) => ({ path: `frame-${i}.png`, width: 2, height: 2, size: 20 }));
  const result = { path: 'output.gif', size: 2000, format: 'gif', width: 2, height: 2, frameCount: 150, frames };
  return { safety: module.exports, state, result };
}

test('motion safety checks every output frame in bounded batches and binds the output digest', async () => {
  const { safety, state, result } = setup();
  await safety.check(result); await safety.verify(result);
  assert.deepEqual(state.calls, [54,54,42]);
  state.digest = 'b'.repeat(32);
  await assert.rejects(safety.verify(result), { code: 'FILE_CHANGED' });
  state.digest = 'a'.repeat(32);
  await assert.rejects(safety.verify(result), { code: 'UNVERIFIED' });
});

test('motion safety never approves incomplete, duplicated, oversized or mismatched frame lists', async () => {
  const { safety, result } = setup();
  for (const candidate of [
    { ...result, frameCount: 149 }, { ...result, frames: [] },
    { ...result, frames: result.frames.concat(result.frames[0]), frameCount: 151 },
    { ...result, frames: result.frames.map(() => result.frames[0]) },
    { ...result, width: 3 },
  ]) await assert.rejects(safety.check(candidate), { code: 'UNVERIFIED' });
});

test('every non-pass outcome blocks motion output and cancellation cannot register an approval', async () => {
  for (const verdict of ['REJECTED', 'REVIEW', 'UNAVAILABLE', 'TIMEOUT', 'CANCELLED']) {
    const { safety, state, result } = setup(); state.verdict = verdict;
    await assert.rejects(safety.check(result), { code: verdict });
    await assert.rejects(safety.verify(result), { code: 'UNVERIFIED' });
  }
  const { safety, state, result } = setup(), signal = { aborted: false };
  state.afterCheck = () => { signal.aborted = true; };
  await assert.rejects(safety.check(result, { signal }), { code: 'CANCELLED' });
  await assert.rejects(safety.verify(result), { code: 'UNVERIFIED' });
});

test('expired motion approvals recheck every frame; service failures stay closed', async () => {
  const { safety, state, result } = setup();
  await safety.check(result); state.expired = true;
  await safety.verify(result);
  assert.equal(state.calls.reduce((a,b) => a+b,0), 300);
  state.expired = true; state.verdict = 'UNAVAILABLE';
  await assert.rejects(safety.verify(result), { code: 'UNAVAILABLE' });
});

test('motion output changes during moderation and altered metadata cannot be delivered', async () => {
  const { safety, state, result } = setup();
  state.afterCheck = () => { state.digest = 'c'.repeat(32); };
  await assert.rejects(safety.check(result), { code: 'FILE_CHANGED' });
  state.afterCheck = null; await safety.check(result);
  for (const values of [{ format: 'mp4' }, { width: 3 }, { size: 3000 }]) await assert.rejects(safety.verify({ ...result, ...values }), { code: 'UNVERIFIED' });
  safety.revoke(result);
  await assert.rejects(safety.verify(result), { code: 'UNVERIFIED' });
});

test('motion preflight rejects an unconfigured safety service', () => {
  const { safety, state } = setup(); state.configured = false;
  assert.throws(() => safety.ensureAvailable(), { code: 'UNAVAILABLE' });
});
