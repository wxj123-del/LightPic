const test = require('node:test');
const assert = require('node:assert/strict');
const api = require('../miniprogram/utils/workflow-presets');

const PRESETS_KEY = 'lightpic.workflow-presets.v1';
const VARIANTS_KEY = 'lightpic.workflow-variants.v1';

function platform() {
  const state = { values: new Map(), writes: 0, failRead: false, failWrite: false };
  global.wx = {
    getStorageSync(key) {
      if (state.failRead) throw new Error('read failed');
      return state.values.has(key) ? state.values.get(key) : '';
    },
    setStorageSync(key, value) {
      if (state.failWrite) throw new Error('write failed');
      state.writes += 1;
      state.values.set(key, value);
    },
  };
  return state;
}

test('built-in presets and default variants are usable and independent from callers', () => {
  const state = platform();
  const entries = api.listPresets();
  assert.ok(entries.length >= 3);
  entries.forEach((entry) => {
    assert.equal(entry.builtin, true);
    assert.deepEqual(api.validateConfig(entry.config), entry.config);
  });
  entries[0].config.edge = 1;
  assert.notEqual(api.listPresets()[0].config.edge, 1);
  const variants = api.listVariants();
  assert.equal(variants.length, 4);
  assert.deepEqual(variants.map((entry) => entry.selected), [true, true, true, false]);
  assert.deepEqual(variants.map((entry) => [entry.width, entry.height]), [[512, 512], [1080, 1080], [1080, 1440], [1200, 900]]);
  variants[0].width = 12;
  assert.equal(api.listVariants()[0].width, 512);
  assert.equal(state.writes, 0);
});

test('preset save, update and delete preserve white-listed config in versioned storage', () => {
  const state = platform();
  const input = { name: '  分享配方  ', config: { edge: '2048', quality: '88.5', tool: 'crop', unrelated: { nested: true } } };
  const saved = api.savePreset(input);
  assert.equal(saved.name, '分享配方');
  assert.equal(saved.builtin, false);
  assert.equal(saved.config.edge, 2048);
  assert.equal(saved.config.quality, 88.5);
  assert.equal('tool' in saved.config, false);
  assert.equal('unrelated' in saved.config, false);
  assert.equal(state.values.get(PRESETS_KEY).version, 1);
  input.config.edge = 40;
  saved.config.edge = 20;
  assert.equal(api.listPresets().find((entry) => entry.id === saved.id).config.edge, 2048);
  const updated = api.savePreset({ id: saved.id, name: '高清分享', config: { format: 'png' } });
  assert.equal(updated.id, saved.id);
  assert.equal(updated.config.format, 'png');
  assert.equal(api.listPresets().filter((entry) => !entry.builtin).length, 1);
  assert.equal(api.deletePreset(saved.id), true);
  assert.equal(api.deletePreset(saved.id), false);
  assert.equal(api.listPresets().filter((entry) => !entry.builtin).length, 0);
});

test('built-in presets are protected while their settings can be saved as a custom copy', () => {
  platform();
  const builtin = api.BUILTIN_PRESETS[0];
  assert.throws(() => api.savePreset(builtin), /内置/);
  assert.throws(() => api.deletePreset(builtin.id), /内置/);
  assert.throws(() => api.savePreset({ id: 'missing', name: '新名字', config: {} }), /不存在/);
  const saved = api.savePreset({ name: builtin.name, config: builtin.config });
  assert.notEqual(saved.id, builtin.id);
  assert.deepEqual(saved.config, builtin.config);
});

test('twenty-preset cap rejects new records without evicting old records but permits updates', () => {
  const state = platform();
  for (let index = 0; index < 20; index += 1) api.savePreset({ name: '预设 ' + index, config: {} });
  const oldValue = structuredClone(state.values.get(PRESETS_KEY));
  assert.throws(() => api.savePreset({ name: '预设 21', config: {} }), /最多保存 20/);
  assert.deepEqual(state.values.get(PRESETS_KEY), oldValue);
  const first = api.listPresets().find((entry) => !entry.builtin);
  api.savePreset({ id: first.id, name: '更新预设', config: {} });
  assert.equal(api.listPresets().filter((entry) => !entry.builtin).length, 20);
});

test('configuration rejects invalid numeric, enum, color and watermark values', () => {
  const bad = [
    { resizeMode: 'stretch' }, { fit: 'stretch' }, { format: 'gif' },
    { edge: 0 }, { width: 4097 }, { height: 2.5 }, { edge: '' }, { edge: null }, { width: true },
    { resizeMode: 'exact', width: 4096, height: 4096 },
    { quality: 0 }, { quality: 101 }, { targetKB: -1 }, { targetKB: 61441 }, { targetKB: Infinity },
    { background: '#fff' }, { color: 'red' }, { watermarkEnabled: 'true' },
    { watermarkText: 'a'.repeat(61) }, { watermarkEnabled: true, watermarkText: '   ' },
    { fontSize: 401 }, { opacity: NaN }, { opacity: 101 }, { angle: -181 }, { watermarkPosition: 'top' },
    { format: 'png', targetKB: 100 },
  ];
  bad.forEach((config) => assert.throws(() => api.validateConfig(config), Error, JSON.stringify(config)));
  [null, [], 123, 'bad'].forEach((config) => assert.throws(() => api.validateConfig(config), /配置无效/));
  assert.deepEqual(api.validateConfig(), api.DEFAULT_CONFIG);
  assert.equal(api.validateConfig({ watermarkText: '', background: '#AAbbCC', quality: 80.5 }).background, '#aabbcc');
  assert.equal(api.validateConfig({ format: 'png', targetKB: 0 }).format, 'png');
});

test('names are trimmed and limited by Unicode characters before saving', () => {
  const state = platform();
  ['', '  ', '长'.repeat(25), null].forEach((name) => {
    assert.throws(() => api.savePreset({ name, config: {} }), /名称/);
  });
  assert.equal(state.writes, 0);
  const name = '图'.repeat(24);
  assert.equal(api.savePreset({ name, config: {} }).name, name);
});

test('corrupt, future-version and partially invalid preset storage is never silently rewritten', () => {
  const state = platform();
  const valid = api.savePreset({ name: '有效', config: {} });
  const damagedValues = [null, 'bad', [], { version: 2, presets: [] }, { version: 1, presets: [valid, { id: 'broken', name: '缺失配置' }] }];
  damagedValues.forEach((value) => {
    state.values.set(PRESETS_KEY, value);
    const oldValue = structuredClone(value);
    const writes = state.writes;
    const visible = api.listPresets();
    assert.ok(visible.length >= api.BUILTIN_PRESETS.length);
    if (value && value.version === 1) assert.equal(visible.at(-1).id, valid.id);
    assert.throws(() => api.savePreset({ name: '新的', config: {} }), /数据异常/);
    assert.throws(() => api.deletePreset(valid.id), /数据异常/);
    assert.deepEqual(state.values.get(PRESETS_KEY), oldValue);
    assert.equal(state.writes, writes);
  });
});

test('storage failures leave previously saved presets unchanged and do not poison later writes', () => {
  const state = platform();
  const saved = api.savePreset({ name: '保留', config: { edge: 2048 } });
  const oldValue = structuredClone(state.values.get(PRESETS_KEY));
  state.failWrite = true;
  assert.throws(() => api.savePreset({ id: saved.id, name: '改动', config: {} }), /write failed/);
  assert.throws(() => api.deletePreset(saved.id), /write failed/);
  assert.deepEqual(state.values.get(PRESETS_KEY), oldValue);
  state.failRead = true;
  assert.equal(api.listPresets().length, api.BUILTIN_PRESETS.length);
  assert.throws(() => api.savePreset({ name: '新预设', config: {} }), /read failed/);
  state.failRead = false;
  state.failWrite = false;
  assert.equal(api.deletePreset(saved.id), true);
});

test('variant configurations persist selection, dimensions and format independently from presets', () => {
  const state = platform();
  const source = api.listVariants();
  source[0].selected = false;
  source[0].width = '640';
  source[0].height = '640';
  source[0].format = 'png';
  source[0].unexpected = { nested: true };
  const result = api.saveVariants(source);
  assert.equal(state.values.get(VARIANTS_KEY).version, 1);
  assert.equal(state.values.has(PRESETS_KEY), false);
  source[0].width = 200;
  result[0].width = 300;
  const reloaded = api.listVariants();
  assert.equal(reloaded[0].width, 640);
  assert.equal(reloaded[0].selected, false);
  assert.equal(reloaded[0].format, 'png');
  assert.equal('unexpected' in reloaded[0], false);
  api.saveVariants(reloaded.map((entry) => Object.assign({}, entry, { selected: false })));
  assert.equal(api.listVariants().some((entry) => entry.selected), false);
});

test('variant saves reject empty, oversized, duplicate and invalid configurations without changing storage', () => {
  const state = platform();
  api.saveVariants(api.listVariants());
  const original = structuredClone(state.values.get(VARIANTS_KEY));
  const defaults = api.listVariants();
  const bad = [
    [], Array(7).fill(defaults[0]), [defaults[0], defaults[0]],
    [defaults[0], Object.assign({}, defaults[1], { name: defaults[0].name })],
    [Object.assign({}, defaults[0], { selected: 'true' })],
    [Object.assign({}, defaults[0], { id: '../bad' })],
    [Object.assign({}, defaults[0], { format: 'png', targetKB: 100 })],
  ];
  bad.forEach((variants) => assert.throws(() => api.saveVariants(variants), Error));
  assert.deepEqual(state.values.get(VARIANTS_KEY), original);
});

test('corrupt variants fall back for reading but stay intact and reject modifications', () => {
  const state = platform();
  const values = [null, 'invalid', { version: 2, variants: [] }, { version: 1, variants: [] }, { version: 1, variants: [{ id: 'bad' }] }];
  values.forEach((value) => {
    state.values.set(VARIANTS_KEY, value);
    const oldValue = structuredClone(value);
    assert.deepEqual(api.listVariants(), api.DEFAULT_VARIANTS);
    assert.throws(() => api.saveVariants(api.DEFAULT_VARIANTS), /数据异常/);
    assert.deepEqual(state.values.get(VARIANTS_KEY), oldValue);
  });
  assert.equal(state.writes, 0);
});

test('variant write or read failures preserve saved specifications', () => {
  const state = platform();
  const saved = api.saveVariants(api.listVariants().slice(0, 2));
  const original = structuredClone(state.values.get(VARIANTS_KEY));
  state.failWrite = true;
  assert.throws(() => api.saveVariants(api.DEFAULT_VARIANTS), /write failed/);
  assert.deepEqual(state.values.get(VARIANTS_KEY), original);
  state.failRead = true;
  assert.deepEqual(api.listVariants(), api.DEFAULT_VARIANTS);
  assert.throws(() => api.saveVariants(saved), /read failed/);
  assert.deepEqual(state.values.get(VARIANTS_KEY), original);
});
