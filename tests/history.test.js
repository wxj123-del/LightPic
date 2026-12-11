const test = require('node:test');
const assert = require('node:assert/strict');

const MEGABYTE = 1024 * 1024;
const OWN_DIRECTORY = '/data/lightpic-history/';

function platform() {
  const state = {
    entries: [], files: new Map(), deleted: [], copied: [],
    failWrite: false, failCopyAt: 0, activeCopies: 0, maxActiveCopies: 0,
  };
  const manager = {
    access(options) { options.success({}); },
    mkdir(options) { options.success({}); },
    getFileInfo(options) {
      if (state.files.has(options.filePath)) options.success({ size: state.files.get(options.filePath) });
      else options.fail({ errMsg: 'ENOENT: file does not exist' });
    },
    copyFile(options) {
      state.copied.push(options.destPath);
      state.activeCopies += 1;
      state.maxActiveCopies = Math.max(state.maxActiveCopies, state.activeCopies);
      setImmediate(() => {
        state.activeCopies -= 1;
        if (state.copied.length === state.failCopyAt) options.fail(new Error('copy failed'));
        else {
          state.files.set(options.destPath, state.files.get(options.srcPath));
          options.success({});
        }
      });
    },
    unlink(options) {
      state.deleted.push(options.filePath);
      state.files.delete(options.filePath);
      options.success({});
    },
  };
  global.wx = {
    env: { USER_DATA_PATH: '/data' },
    getFileSystemManager: () => manager,
    getStorageSync: () => structuredClone(state.entries),
    setStorageSync(_key, entries) {
      if (state.failWrite) throw new Error('storage failed');
      state.entries = structuredClone(entries);
    },
  };
  delete require.cache[require.resolve('../miniprogram/utils/history')];
  state.api = require('../miniprogram/utils/history');
  state.source = (path, size = 1024) => {
    state.files.set(path, size);
    return { path, width: 800, height: 600, size };
  };
  state.ownedFiles = () => [...state.files.keys()].filter((path) => path.startsWith(OWN_DIRECTORY));
  return state;
}

test('history copies outputs to persistent storage and returns display metadata', async () => {
  const state = platform();
  const source = state.source('/tmp/output.png', 2048);
  const [entry] = await state.api.addHistory([source], 'crop');
  assert.ok(entry.path.startsWith(OWN_DIRECTORY));
  assert.notEqual(entry.path, source.path);
  assert.equal(state.files.get(entry.path), 2048);
  assert.equal(entry.format, 'PNG');
  assert.equal(entry.label, '自由裁剪');
  assert.equal(entry.sizeText, '2 KB');
  assert.match(entry.dateText, /今天/);
  assert.equal(entry.width, 800);
  assert.equal(entry.height, 600);
  assert.equal((await state.api.listHistory())[0].id, entry.id);
  assert.ok(state.files.has(source.path));
});

test('concurrent additions preserve every result and serialize file writes', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  await Promise.all(Array.from({ length: 5 }, () => state.api.addHistory([source], 'compress')));
  const entries = await state.api.listHistory();
  assert.equal(entries.length, 5);
  assert.equal(new Set(entries.map((entry) => entry.id)).size, 5);
  assert.equal(state.maxActiveCopies, 1);
  assert.equal(state.ownedFiles().length, 5);
});

test('backup lookup keeps exact result identity and drops evicted or deleted copies', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  const [entry] = await state.api.addHistory([source], 'crop');
  assert.equal((await state.api.findBackup(source)).path, entry.path);
  assert.equal(await state.api.findBackup({ ...source, size: source.size + 1 }), null);
  await state.api.removeHistory(entry.id);
  assert.equal(await state.api.findBackup(source), null);
  await state.api.addHistory([source], 'crop');
  await state.api.addHistory(Array.from({ length: 20 }, (_, i) => state.source(`/tmp/new-${i}.png`)), 'crop');
  assert.equal(await state.api.findBackup(source), null);
});

test('twenty-entry cap removes old copies without deleting sources', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  const oldEntries = await state.api.addHistory(Array(5).fill(source), 'crop');
  const added = await state.api.addHistory(Array(22).fill(source), 'grid');
  assert.equal(added.length, 20);
  assert.equal((await state.api.listHistory()).length, 20);
  assert.equal(state.ownedFiles().length, 20);
  assert.ok(oldEntries.every((entry) => state.deleted.includes(entry.path)));
  assert.ok(state.files.has(source.path));
});

test('60 MB cap evicts old files and skips needless copies within a large batch', async () => {
  const state = platform();
  const [oldEntry] = await state.api.addHistory([state.source('/tmp/old.jpg', 40 * MEGABYTE)], 'crop');
  const large = state.source('/tmp/large.jpg', 35 * MEGABYTE);
  const added = await state.api.addHistory(Array(9).fill(large), 'grid');
  const entries = await state.api.listHistory();
  assert.equal(added.length, 1);
  assert.equal(state.copied.length, 2);
  assert.ok(entries.reduce((sum, entry) => sum + entry.size, 0) <= 60 * MEGABYTE);
  assert.ok(state.deleted.includes(oldEntry.path));
  assert.equal(state.ownedFiles().length, 1);
});

test('storage failure rolls back new copies and preserves the prior history', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  await state.api.addHistory([source], 'crop');
  const previous = structuredClone(state.entries);
  state.failWrite = true;
  await assert.rejects(state.api.addHistory([source, source], 'compress'), /storage failed/);
  state.failWrite = false;
  assert.deepEqual(state.entries, previous);
  assert.deepEqual(state.ownedFiles(), previous.map((entry) => entry.path));
  assert.ok(state.files.has(source.path));
});

test('partial copy failure removes the copied batch and does not poison the write queue', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  await state.api.addHistory([source], 'crop');
  const previous = structuredClone(state.entries);
  state.failCopyAt = state.copied.length + 2;
  await assert.rejects(state.api.addHistory([source, source], 'grid'), /copy failed/);
  assert.deepEqual(state.entries, previous);
  assert.deepEqual(state.ownedFiles(), previous.map((entry) => entry.path));
  state.failCopyAt = 0;
  await state.api.addHistory([source], 'compress');
  assert.equal((await state.api.listHistory()).length, 2);
});

test('listing drops missing result files from persisted metadata', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  const entries = await state.api.addHistory([source, source], 'crop');
  state.files.delete(entries[0].path);
  assert.deepEqual((await state.api.listHistory()).map((entry) => entry.id), [entries[1].id]);
  assert.equal(state.entries.length, 1);
});

test('remove deletes one owned copy and clear never deletes foreign or traversal paths', async () => {
  const state = platform();
  const source = state.source('/tmp/output.jpg');
  const entries = await state.api.addHistory([source, source], 'crop');
  await state.api.removeHistory(entries[0].id);
  assert.equal((await state.api.listHistory()).length, 1);
  assert.equal(state.files.has(entries[0].path), false);
  assert.ok(state.files.has(entries[1].path));
  const foreignPaths = ['/data/personal.jpg', OWN_DIRECTORY + '../personal.jpg', OWN_DIRECTORY + '..', OWN_DIRECTORY + 'nested/personal.jpg'];
  foreignPaths.forEach((path, index) => {
    state.files.set(path, 20);
    state.entries.push({ id: 'foreign-' + index, path, size: 20 });
  });
  await state.api.clearHistory();
  assert.equal((await state.api.listHistory()).length, 0);
  foreignPaths.forEach((path) => assert.ok(state.files.has(path)));
  assert.ok(state.files.has(source.path));
  assert.ok(state.deleted.every((path) => /^\/data\/lightpic-history\/[a-z0-9-]+\.(jpg|png)$/.test(path)));
});

test('a single file above capacity is rejected before copying or changing history', async () => {
  const state = platform();
  const source = state.source('/tmp/large.jpg', 61 * MEGABYTE);
  await assert.rejects(state.api.addHistory([source], 'compress'), /60 MB/);
  assert.equal(state.copied.length, 0);
  assert.equal(state.entries.length, 0);
});
