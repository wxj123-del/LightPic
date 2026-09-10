const test = require('node:test');
const assert = require('node:assert/strict');
const geometry = require('../miniprogram/utils/geometry');
const { DEFAULT_OPTIONS, getImageInfo, processImages, renderPixelatedPreview } = require('../miniprogram/utils/image-engine');

function fakePlatform(sizeFunction) {
  const operations = [];
  const exports = [];
  const removed = [];
  const sizes = new Map();
  const context = {
    clearRect() { operations.length = 0; },
    fillRect(...args) { operations.push({ type: 'background', color: this.fillStyle, args }); },
    drawImage(image, ...args) { operations.push({ type: 'image', path: image.src, args }); },
    getImageData(x, y, width, height) { return { data: new Uint8ClampedArray(width * height * 4).fill(255) }; },
    save() {}, restore() {}, translate() {}, rotate() {}, scale() {},
    fillText(text, ...args) { operations.push({ type: 'text', text, args }); },
    measureText(text) { return { width: text.length * 20 }; },
  };
  const canvas = {
    width: 0, height: 0,
    getContext() { return context; },
    createImage() {
      return {
        set src(value) {
          this.path = value;
          setImmediate(() => {
            if (value === 'broken') { if (this.onerror) this.onerror(); }
            else if (this.onload) this.onload();
          });
        },
        get src() { return this.path; },
      };
    },
  };
  global.wx = {
    getImageInfo({ src, success }) { success({ path: src, width: 1200, height: 800 }); },
    getFileInfo({ filePath, success }) { success({ size: sizes.get(filePath) || 200000 }); },
    getFileSystemManager() { return { unlink({ filePath }) { removed.push(filePath); } }; },
    canvasToTempFilePath(parameters) {
      setImmediate(() => {
        const path = `output-${exports.length + 1}.${parameters.fileType}`;
        const snapshot = { width: canvas.width, height: canvas.height, operations: operations.slice(), quality: parameters.quality, path };
        exports.push(snapshot);
        sizes.set(path, sizeFunction ? sizeFunction(snapshot) : Math.ceil(canvas.width * canvas.height * parameters.quality));
        parameters.success({ tempFilePath: path });
      });
    },
  };
  return { canvas, exports, operations, removed };
}

const first = { path: 'first.jpg', width: 1001, height: 1000, size: 1500000, name: 'first.jpg', id: 'first' };
const second = { path: 'second.jpg', width: 800, height: 1200, size: 1500000, name: 'second.jpg', id: 'second' };

test('odd-sized grid covers every source pixel exactly once', () => {
  const rects = geometry.gridRects(1001, 1000, 3, 3);
  assert.equal(rects.length, 9);
  assert.equal(rects.reduce((sum, rect) => sum + rect.width * rect.height, 0), 1001000);
  for (let row = 0; row < 3; row += 1) {
    const cells = rects.slice(row * 3, row * 3 + 3);
    assert.equal(cells[0].x, 0);
    assert.equal(cells[0].x + cells[0].width, cells[1].x);
    assert.equal(cells[1].x + cells[1].width, cells[2].x);
    assert.equal(cells[2].x + cells[2].width, 1001);
  }
  assert.equal(rects[6].y + rects[6].height, 1000);
  assert.throws(() => geometry.gridRects(2, 2, 3, 3), /像素不足/);
});

test('dimension limit obeys both edge length and pixel budget', () => {
  for (const input of [[10000, 10000], [100000, 300], [5000, 3000]]) {
    const result = geometry.fitDimensions(...input);
    assert.ok(result.width <= 4096 && result.height <= 4096);
    assert.ok(result.width * result.height <= 12000000);
    assert.equal(result.limited, true);
  }
  assert.deepEqual(geometry.fitDimensions(600, 400), { width: 600, height: 400, limited: false });
  assert.throws(() => geometry.fitDimensions(NaN, 5));
  assert.throws(() => geometry.fitDimensions(5, 0));
});

test('cover crop is centered and preserves source ratio', () => {
  assert.deepEqual(geometry.coverRect(1200, 800, 600, 600), { x: 200, y: 0, width: 800, height: 800 });
  assert.deepEqual(geometry.coverRect(800, 1200, 600, 300), { x: 0, y: 400, width: 800, height: 400 });
});

test('crop clamps edges and rotation normalizes quarter turns', () => {
  assert.deepEqual(geometry.clampCrop({ x: -10, y: 90, width: 60, height: 100 }, 100, 100), { x: 0, y: 90, width: 50, height: 10 });
  assert.deepEqual(geometry.clampCrop({ x: 200, y: 200, width: 60, height: 100 }, 100, 100), { x: 99, y: 99, width: 1, height: 1 });
  assert.equal(geometry.normalizedRotation(-90), 270);
  assert.throws(() => geometry.normalizedRotation(15));
});

test('collage cells fit each supported layout and retain gaps', () => {
  for (const collageLayout of ['grid', 'vertical', 'horizontal']) {
    const plan = geometry.collagePlan(5, { ...DEFAULT_OPTIONS, collageLayout, width: 1000, gap: 12 });
    assert.equal(plan.cells.length, 5);
    for (const cell of plan.cells) {
      assert.ok(cell.width > 0 && cell.height > 0);
      assert.ok(cell.x >= 12 && cell.y >= 12);
      assert.ok(cell.x + cell.width <= plan.width - 12);
      assert.ok(cell.y + cell.height <= plan.height - 12);
    }
  }
});

test('incomplete collage rows fill the width with equal cells and exact gaps', () => {
  for (const count of [3, 5, 7, 8]) {
    for (const columns of [2, 3]) {
      const plan = geometry.collagePlan(count, { ...DEFAULT_OPTIONS, collageLayout: 'grid', columns, width: 1001, gap: 13 });
      for (let start = 0; start < count; start += columns) {
        const row = plan.cells.slice(start, start + columns);
        assert.equal(row[0].x, 13);
        assert.equal(row[row.length - 1].x + row[row.length - 1].width, plan.width - 13);
        for (let index = 1; index < row.length; index += 1) {
          assert.equal(row[index].x - row[index - 1].x - row[index - 1].width, 13);
          assert.equal(row[index].y, row[0].y);
          assert.ok(Math.abs(row[index].width - row[0].width) <= 1);
        }
      }
    }
  }
});

test('complete six- and nine-image grids retain three equal columns', () => {
  for (const count of [6, 9]) {
    const plan = geometry.collagePlan(count, { ...DEFAULT_OPTIONS, collageLayout: 'grid', columns: 3, width: 1232, gap: 8 });
    for (const cell of plan.cells) assert.equal(cell.width, 400);
    assert.deepEqual(plan.cells.slice(-3).map((cell) => cell.x), [8, 416, 824]);
  }
});

test('metadata reports actual file bytes and retains resolved path', async () => {
  fakePlatform();
  assert.deepEqual(await getImageInfo('photo.jpg'), { path: 'photo.jpg', width: 1200, height: 800, size: 200000 });
});

test('metadata preserves rooted package paths when WeChat removes their leading slash', async () => {
  fakePlatform();
  const inspected = [];
  global.wx.getImageInfo = ({ success }) => success({ path: 'images/sample.jpg', width: 1200, height: 800 });
  global.wx.getFileInfo = ({ filePath, success }) => { inspected.push(filePath); success({ size: 23456 }); };
  assert.equal((await getImageInfo('/images/sample.jpg')).path, '/images/sample.jpg');
  assert.deepEqual(inspected, ['/images/sample.jpg']);
  global.wx.getImageInfo = ({ success }) => success({ path: 'wxfile://tmp/sample.jpg', width: 1200, height: 800 });
  assert.equal((await getImageInfo('/images/sample.jpg')).path, 'wxfile://tmp/sample.jpg');
});

test('batch exports finish before the next image draws', async () => {
  const mock = fakePlatform();
  const progress = [];
  const results = await processImages(mock.canvas, [first, second], { tool: 'convert' }, (value) => progress.push(value));
  assert.equal(results.length, 2);
  assert.equal(mock.exports[0].operations.find((op) => op.type === 'image').path, first.path);
  assert.equal(mock.exports[1].operations.find((op) => op.type === 'image').path, second.path);
  assert.equal(results[0].size, Math.ceil(first.width * first.height * 0.8));
  assert.equal(results[1].sourceId, second.id);
  assert.deepEqual(progress.map((value) => value.completed), [1, 2]);
});

test('grid processes first image in row order without losing odd pixels', async () => {
  const mock = fakePlatform();
  const results = await processImages(mock.canvas, [first, second], { tool: 'grid', format: 'png' });
  assert.equal(results.length, 9);
  assert.equal(results.reduce((sum, result) => sum + result.width * result.height, 0), first.width * first.height);
  assert.ok(mock.exports.every((output) => output.operations.find((op) => op.type === 'image').path === first.path));
  assert.deepEqual(mock.exports[8].operations.find((op) => op.type === 'image').args.slice(0, 4), [667, 666, 334, 334]);
});

test('PNG preserves transparency and JPEG paints the selected background', async () => {
  const mock = fakePlatform();
  await processImages(mock.canvas, [first], { tool: 'convert', format: 'png' });
  assert.equal(mock.exports[0].operations.some((op) => op.type === 'background'), false);
  await processImages(mock.canvas, [first], { tool: 'convert', format: 'jpg', background: '#12ab34' });
  assert.equal(mock.exports[1].operations[0].color, '#12ab34');
});

test('resize locks aspect ratio and crop swaps dimensions after rotation', async () => {
  const mock = fakePlatform();
  const resized = await processImages(mock.canvas, [second], { tool: 'resize', width: 600, height: 600, keepRatio: true });
  assert.equal(resized[0].width, 400);
  assert.equal(resized[0].height, 600);
  const cropped = await processImages(mock.canvas, [first], { tool: 'crop', crop: { x: 20, y: 30, width: 300, height: 200 }, rotation: 90 });
  assert.equal(cropped[0].width, 200);
  assert.equal(cropped[0].height, 300);
  assert.deepEqual(mock.exports[1].operations.find((op) => op.type === 'image').args.slice(0, 4), [20, 30, 300, 200]);
});

test('target compression searches quality and cleans discarded exports', async () => {
  const mock = fakePlatform((output) => Math.ceil(output.width * output.height * output.quality));
  const [result] = await processImages(mock.canvas, [first], { tool: 'compress', targetKB: 300, quality: 90 });
  assert.ok(result.size <= 300 * 1024);
  assert.ok(result.size > 290 * 1024);
  assert.equal(result.width, first.width);
  assert.equal(result.warning, undefined);
  assert.equal(mock.removed.length, mock.exports.length - 1);
  assert.ok(!mock.removed.includes(result.path));
});

test('target PNG compression reduces dimensions when quality cannot reduce size', async () => {
  const mock = fakePlatform((output) => output.width * output.height * 4);
  const [result] = await processImages(mock.canvas, [first], { tool: 'compress', format: 'png', targetKB: 150 });
  assert.ok(result.size <= 150 * 1024);
  assert.ok(result.width < first.width && result.height < first.height);
});

test('unreachable byte targets produce an explicit warning', async () => {
  const mock = fakePlatform(() => 5000);
  const [result] = await processImages(mock.canvas, [first], { tool: 'compress', targetKB: 1 });
  assert.equal(result.size, 5000);
  assert.match(result.warning, /未能达到 1 KB/);
});

test('collage draws cover crops and exports only after every source loads', async () => {
  const mock = fakePlatform();
  const [result] = await processImages(mock.canvas, [first, second], { tool: 'collage', width: 1200, gap: 0, columns: 2 });
  assert.equal(result.width, 1200);
  assert.equal(result.height, 600);
  const drawn = mock.exports[0].operations.filter((op) => op.type === 'image');
  assert.equal(drawn.length, 2);
  assert.deepEqual(drawn[1].args.slice(0, 4), [0, 200, 800, 800]);
});

test('cancellation retains completed results and prevents subsequent output', async () => {
  const mock = fakePlatform();
  const signal = { aborted: false };
  await assert.rejects(processImages(mock.canvas, [first, second], { tool: 'convert', signal }, () => { signal.aborted = true; }), (error) => {
    assert.equal(error.code, 'CANCELLED');
    assert.equal(error.partialResults.length, 1);
    return true;
  });
  assert.equal(mock.exports.length, 1);
});

test('broken image rejects without exporting and canvas becomes available again', async () => {
  const mock = fakePlatform();
  await assert.rejects(processImages(mock.canvas, [{ ...first, path: 'broken' }], { tool: 'convert' }), /无法解码/);
  assert.equal(mock.exports.length, 0);
  assert.equal((await processImages(mock.canvas, [first], { tool: 'convert' })).length, 1);
});

test('oversized output warns, invalid inputs fail before canvas allocation', async () => {
  const mock = fakePlatform();
  const [result] = await processImages(mock.canvas, [first], { tool: 'resize', width: 6000, height: 6000, keepRatio: false });
  assert.ok(result.width * result.height <= geometry.MAX_PIXELS);
  assert.match(result.warning, /安全范围/);
  await assert.rejects(processImages(mock.canvas, [first], { width: Infinity, tool: 'resize' }), /大于 0/);
  await assert.rejects(processImages(mock.canvas, [first], { format: 'gif' }), /JPG 和 PNG/);
  await assert.rejects(processImages(mock.canvas, [first], { quality: 101 }), /质量/);
  await assert.rejects(processImages(mock.canvas, [{ ...first, width: 10000, height: 10000 }], {}), /6400 万/);
});

test('concurrent use of the same canvas is rejected', async () => {
  const mock = fakePlatform();
  const running = processImages(mock.canvas, [first], { tool: 'convert' });
  await assert.rejects(processImages(mock.canvas, [second], { tool: 'convert' }), (error) => error.code === 'BUSY');
  await running;
});

test('cancelling an active native export keeps the canvas locked until its callback finishes', async () => {
  const mock = fakePlatform();
  const controller = new AbortController();
  let release;
  let announce;
  const exportStarted = new Promise((resolve) => { announce = resolve; });
  global.wx.canvasToTempFilePath = ({ success }) => {
    release = () => success({ tempFilePath: 'cancelled.jpg' });
    announce();
  };
  const running = processImages(mock.canvas, [first], { tool: 'convert', signal: controller.signal });
  await exportStarted;
  controller.abort();
  await assert.rejects(processImages(mock.canvas, [second], { tool: 'convert' }), (error) => error.code === 'BUSY');
  release();
  await assert.rejects(running, (error) => error.code === 'CANCELLED');
  assert.ok(mock.removed.includes('cancelled.jpg'));
});

test('watermark tiling remains bounded for very small font sizes', async () => {
  const mock = fakePlatform();
  await processImages(mock.canvas, [first], { tool: 'watermark', fontSize: 1, watermarkText: '.', watermarkPosition: 'tile' });
  const texts = mock.exports[0].operations.filter((op) => op.type === 'text');
  assert.ok(texts.length > 0 && texts.length <= 144);
});

test('pixelation validates size before allocation and keeps the device output limit', async () => {
  const mock = fakePlatform();
  assert.equal(DEFAULT_OPTIONS.pixelSize, 24);
  for (const pixelSize of [NaN, Infinity, 0, 1, 2.5, 257]) {
    await assert.rejects(processImages(mock.canvas, [first], { tool: 'pixelate', pixelSize }), /像素块大小/);
  }
  assert.equal(mock.canvas.width, 0);
  const [result] = await processImages(mock.canvas, [{ ...first, width: 6000, height: 4000 }], { tool: 'pixelate', pixelSize: 256 });
  assert.ok(result.width <= 4096 && result.height <= 4096);
  assert.ok(result.width * result.height <= 12000000);
  assert.match(result.warning, /安全范围/);
});

test('pixelated preview does not export files and shares canvas concurrency protection', async () => {
  const mock = fakePlatform();
  const running = renderPixelatedPreview(mock.canvas, second, { pixelSize: 24, rotation: 90 });
  await assert.rejects(processImages(mock.canvas, [first], { tool: 'convert' }), (error) => error.code === 'BUSY');
  await assert.rejects(renderPixelatedPreview(mock.canvas, first, {}), (error) => error.code === 'BUSY');
  assert.deepEqual(await running, { width: 720, height: 480 });
  assert.equal(mock.exports.length, 0);
  assert.deepEqual(await renderPixelatedPreview(mock.canvas, second, {}, 360), { width: 240, height: 360 });
  assert.equal((await processImages(mock.canvas, [first], { tool: 'convert' })).length, 1);
});

test('pixelation supports cancellation between batch images and preview image loading', async () => {
  const mock = fakePlatform();
  const signal = { aborted: false };
  await assert.rejects(processImages(mock.canvas, [first, second], { tool: 'pixelate', signal }, () => { signal.aborted = true; }), (error) => {
    assert.equal(error.code, 'CANCELLED');
    assert.equal(error.partialResults.length, 1);
    return true;
  });
  assert.equal(mock.exports.length, 1);
  const controller = new AbortController();
  const running = renderPixelatedPreview(mock.canvas, first, { signal: controller.signal });
  controller.abort();
  await assert.rejects(running, (error) => error.code === 'CANCELLED');
  assert.deepEqual(await renderPixelatedPreview(mock.canvas, first, {}), { width: 720, height: 719 });
});

test('pixelated preview rejects invalid source data and releases failed canvas loads', async () => {
  const mock = fakePlatform();
  await assert.rejects(renderPixelatedPreview(mock.canvas, null, {}), /路径无效/);
  await assert.rejects(renderPixelatedPreview(mock.canvas, { ...first, width: 10000, height: 10000 }, {}), /6400 万/);
  await assert.rejects(renderPixelatedPreview(mock.canvas, first, {}, Infinity), /大于 0/);
  await assert.rejects(renderPixelatedPreview(mock.canvas, { ...first, path: 'broken' }, {}), /无法解码/);
  assert.equal((await renderPixelatedPreview(mock.canvas, first, {})).width, 720);
  assert.equal(mock.exports.length, 0);
});

function sampleCounter(canvas) {
  const context = canvas.getContext('2d');
  let reads = 0;
  context.getImageData = (x, y, width, height) => {
    reads += 1;
    return { data: new Uint8ClampedArray(width * height * 4).fill(255) };
  };
  return () => reads;
}

test('pixel sample reuse isolates each source and every color-changing option', async () => {
  const mock = fakePlatform();
  const reads = sampleCounter(mock.canvas);
  const source = { ...first, id: 'cache-isolation', path: 'cache-isolation.png', width: 48, height: 32 };
  const options = { tool: 'pixelate', format: 'png', pixelSize: 8 };
  await renderPixelatedPreview(mock.canvas, source, options);
  await processImages(mock.canvas, [source], options);
  assert.equal(reads(), 1);
  for (const change of [{ pixelSize: 16 }, { rotation: 90 }, { flipX: true }, { flipY: true }, { format: 'jpg' }, { background: '#123456' }]) {
    const previous = reads();
    await processImages(mock.canvas, [source], { ...options, ...change });
    assert.equal(reads(), previous + 1);
  }
  for (const change of [{ path: 'cache-other.png' }, { id: 'cache-other' }, { width: 49 }, { height: 33 }, { size: source.size + 1 }]) {
    const previous = reads();
    await processImages(mock.canvas, [{ ...source, ...change }], options);
    assert.equal(reads(), previous + 1);
  }
});

test('pixel color cache evicts older entries after its entry limit', async () => {
  const mock = fakePlatform();
  const reads = sampleCounter(mock.canvas);
  const sources = Array.from({ length: 20 }, (_, index) => ({ ...first, path: `cache-entry-${index}.png`, width: 32, height: 32 }));
  const options = { tool: 'pixelate', format: 'png', pixelSize: 16 };
  for (const source of sources) await processImages(mock.canvas, [source], options);
  assert.equal(reads(), 20);
  await processImages(mock.canvas, [sources[19]], options);
  assert.equal(reads(), 20);
  await processImages(mock.canvas, [sources[0]], options);
  assert.equal(reads(), 21);
});

test('pixel sample byte limit evicts old grids while preserving the latest preview through a batch', { timeout: 60000 }, async () => {
  const mock = fakePlatform();
  const context = mock.canvas.getContext('2d');
  context.fillRect = () => {};
  const reads = sampleCounter(mock.canvas);
  const sources = Array.from({ length: 9 }, (_, index) => ({ ...first, path: `cache-byte-${index}.png`, width: 2048, height: 1024 }));
  const options = { tool: 'pixelate', format: 'png', pixelSize: 2 };
  await renderPixelatedPreview(mock.canvas, sources[8], options);
  assert.equal(reads(), 1);
  await processImages(mock.canvas, sources, options);
  assert.equal(reads(), 9, 'batch must reuse its ninth image from the latest preview');
  await processImages(mock.canvas, [sources[8]], options);
  assert.equal(reads(), 9, 'latest preview must remain pinned');
  await processImages(mock.canvas, [sources[0]], options);
  assert.equal(reads(), 10, 'nine 2 MB grids must not all fit the 16 MB cache');
});

test('failed or cancelled pixel sampling cannot poison the cached color grid', async () => {
  const mock = fakePlatform();
  const context = mock.canvas.getContext('2d');
  const source = { ...first, path: 'cache-failed.png', width: 32, height: 32 };
  const options = { tool: 'pixelate', format: 'png', pixelSize: 8 };
  context.getImageData = () => { throw new Error('readback failed'); };
  await assert.rejects(renderPixelatedPreview(mock.canvas, source, options), /readback failed/);
  const signal = { aborted: false };
  context.getImageData = () => {
    signal.aborted = true;
    return { data: new Uint8ClampedArray(64).fill(255) };
  };
  await assert.rejects(renderPixelatedPreview(mock.canvas, source, { ...options, signal }), (error) => error.code === 'CANCELLED');
  const reads = sampleCounter(mock.canvas);
  await processImages(mock.canvas, [source], options);
  assert.equal(reads(), 1);
  await renderPixelatedPreview(mock.canvas, source, options);
  assert.equal(reads(), 1);
});
