const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const engine = require('../miniprogram/utils/image-engine');
const geometry = require('../miniprogram/utils/geometry');

function pageWith(overrides = {}) {
  let definition;
  const calls = [];
  const platform = {
    setNavigationBarTitle() {}, nextTick() {}, pageScrollTo() {}, showToast() {},
    getWindowInfo: () => ({ windowWidth: 375 }),
    env: { USER_DATA_PATH: '/userdata' },
    getFileSystemManager: () => ({
      copyFile: ({ success }) => success(),
      unlink: ({ filePath }) => calls.push({ deleted: filePath }),
    }),
  };
  const history = { addHistory: async (results) => { calls.push(results); return results; } };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/editor/index.js'), 'utf8'), {
    require: (name) => name.includes('image-engine') ? Object.assign({}, engine, overrides) : name.includes('history') ? history : geometry,
    wx: platform, Page: (value) => { definition = value; },
  });
  const page = Object.assign({}, definition, { data: structuredClone(definition.data) });
  page.setData = function(values) {
    for (const [key, value] of Object.entries(values)) {
      const parts = key.split('.'); let owner = this.data;
      for (const part of parts.slice(0, -1)) owner = owner[part];
      owner[parts.at(-1)] = value;
    }
  };
  page.data.active = { id: 'a', path: '/source.png', width: 1200, height: 800, size: 10000 };
  page.data.images = [page.data.active]; page._canvasReady = Promise.resolve({});
  page._frame = { width: 300, height: 200, scale: 0.25 };
  return { page, calls };
}

test('crop preset and drag preserve ratio and clamp within source edges', () => {
  const { page } = pageWith();
  page.setRatio({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(page._crop.width, page._crop.height);
  page.cropStart({ touches: [{ clientX: 10, clientY: 10 }], currentTarget: { dataset: {} } });
  page.cropMove({ touches: [{ clientX: 2000, clientY: -2000 }] });
  assert.equal(page._crop.x, 400); assert.equal(page._crop.y, 0);
  page.cropEnd();
  page.cropStart({ touches: [{ clientX: 100, clientY: 100 }], currentTarget: { dataset: { corner: 'se' } } });
  page.cropMove({ touches: [{ clientX: -200, clientY: 80 }] });
  assert.equal(page._crop.width, page._crop.height);
  assert.ok(page._crop.width > 0 && page._crop.x + page._crop.width <= 1200);
});

test('PNG clears JPEG-only target and rotation keeps locked dimensions consistent', () => {
  const { page } = pageWith();
  page.data.targetIndex = 1; page.data.options.targetKB = 200;
  page.updateOption('format', 'png');
  assert.equal(page.data.options.targetKB, 0); assert.equal(page.data.targetIndex, 0);
  page.data.tool = 'resize'; page.data.options.width = 1200; page.data.options.height = 800;
  page.transform({ currentTarget: { dataset: { key: 'rotation' } } });
  assert.equal(page.data.options.width, 800); assert.equal(page.data.options.height, 1200);
  page.changeOption({ currentTarget: { dataset: { key: 'width' } }, detail: { value: '400' } });
  assert.equal(page.data.options.height, 600);
});

test('collage preview rectangles use the export layout including gaps', () => {
  const { page } = pageWith();
  page.data.tool = 'collage'; page.data.options.collageLayout = 'vertical';
  page.data.images = [page.data.active, Object.assign({}, page.data.active, { id: 'b' })];
  page.updateCollage();
  const plan = geometry.collagePlan(2, page.data.options);
  const scale = Math.min(311 / plan.width, 268 / plan.height);
  assert.equal(page.data.collageCells.length, 2);
  assert.ok(page.data.collageCells[1].style.includes(`top:${plan.cells[1].y * scale}px`));
});

test('failed batch preserves completed outputs and persists them', async () => {
  const partial = { path: '/finished.jpg', width: 40, height: 40, size: 1024, format: 'jpg' };
  const { page, calls } = pageWith({ processImages: async () => { throw Object.assign(new Error('broken input'), { partialResults: [partial] }); } });
  await page.process();
  assert.equal(page.data.busy, false); assert.equal(page.data.results[0].path, '/finished.jpg');
  assert.equal(calls[0].length, 1); assert.match(page.data.error, /部分图片处理失败/);
});

test('compression that grows is reported truthfully, without a claimed reduction', async () => {
  const output = { path: '/result.jpg', width: 1200, height: 800, size: 15000, format: 'jpg' };
  const { page } = pageWith({ processImages: async () => [output] });
  await page.process();
  assert.match(page.data.resultSummary, /增加 50%/);
  assert.equal(page.data.busy, false);
});

test('import failure preserves existing selection and clears import lock', async () => {
  const { page } = pageWith({ getImageInfo: async () => { throw new Error('bad file'); } });
  await page.loadPaths(['/broken.jpg']);
  assert.equal(page.data.images[0].id, 'a');
  assert.equal(page.data.importing, false);
  assert.match(page.data.error, /图片读取失败/);
});

test('selecting another crop source invalidates the previous image result', () => {
  const { page } = pageWith();
  page.data.tool = 'crop';
  page.data.images.push({ id: 'b', path: '/second.png', width: 800, height: 1200, size: 20000 });
  page.data.results = [{ path: '/first-cropped.jpg' }];
  page.selectImage({ currentTarget: { dataset: { index: 1 } } });
  assert.equal(page.data.active.id, 'b');
  assert.equal(page.data.results.length, 0);
});

test('history sources get independent working copies that survive history eviction', async () => {
  const { page, calls } = pageWith();
  const path = await page.copyHistorySource('/userdata/lightpic-history/oldest.jpg');
  assert.match(path, /^\/userdata\/lightpic-working-.*\.jpg$/);
  assert.equal(page._workingCopies.length, 1);
  const local = await page.copyHistorySource('/images/sample.jpg');
  assert.equal(local, '/images/sample.jpg');
  page.onUnload();
  assert.equal(calls[0].deleted, path);
  assert.equal(page._workingCopies.length, 0);
});
