const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCanvas, Image, loadImage } = require('@napi-rs/canvas');
const base = '../miniprogram/';
const safety = require(base + 'utils/image-safety');
const media = require(base + 'utils/media-access');
const history = require(base + 'utils/history');
const print = require(base + 'utils/id-print');
const stitch = require(base + 'packages/screenshots/stitch');
const annotation = require(base + 'packages/screenshots/annotations');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lightpic-screenshots-'));
let sequence = 0;
test.after(() => { delete global.wx; fs.rmSync(tmp, { recursive: true, force: true }); });

function canvas(w = 1, h = 1) {
  const node = createCanvas(w, h);
  node.createImage = () => new Image();
  return node;
}
function source(image) {
  const file = path.join(tmp, ++sequence + '.png');
  fs.writeFileSync(file, image.toBuffer('image/png'));
  return { path: file, width: image.width, height: image.height, size: fs.statSync(file).size };
}
function capture(name) {
  let definition;
  global.Page = value => { definition = value; };
  const file = require.resolve(base + name);
  delete require.cache[file]; require(file); delete global.Page;
  const page = { ...definition, data: structuredClone(definition.data) };
  page.setData = (patch, callback) => { Object.assign(page.data, patch); if (callback) callback(); };
  return page;
}
function platform(t) {
  const state = { chosen: [], checks: [], saved: [], shared: [], history: [], deleted: [], text: [] };
  const files = {
    readFileSync: file => fs.readFileSync(file), writeFileSync: (file, data) => fs.writeFileSync(file, Buffer.from(data)),
    unlink({ filePath }) { state.deleted.push(filePath); fs.rmSync(filePath, { force: true }); },
  };
  global.wx = {
    env: { USER_DATA_PATH: tmp }, getFileSystemManager: () => files,
    getImageInfo: ({ src, success, fail }) => loadImage(src).then(image => success({ path: src, width: image.width, height: image.height }), fail),
    getFileInfo: ({ filePath, success }) => success({ size: fs.statSync(filePath).size }),
    canvasToTempFilePath({ canvas: node, success }) { success({ tempFilePath: source(node).path }); },
    getDeviceInfo: () => ({ platform: 'devtools' }), getWindowInfo: () => ({ pixelRatio: 2 }),
    setNavigationBarTitle() {}, pageScrollTo() {}, showToast() {},
  };
  t.mock.method(safety, 'checkImages', async (images, options) => {
    state.checks.push(images.map(item => item.path));
    if (options.sources && state.reject) throw new Error('内容含违规信息');
  });
  t.mock.method(safety, 'assertReady', () => {});
  t.mock.method(safety, 'checkText', async text => { state.text.push(text); if (state.rejectText) throw new Error('内容含违规信息'); });
  t.mock.method(media, 'chooseImages', async () => state.chosen);
  t.mock.method(media, 'saveImages', async images => state.saved.push(...images.map(item => item.path)));
  t.mock.method(media, 'shareImage', async image => state.shared.push(image.path));
  t.mock.method(history, 'addHistory', async images => state.history.push(...images));
  return state;
}
function screenPage(name) {
  const page = capture('packages/screenshots/pages/' + name + '/index');
  page._work = canvas(); page.data.ready = true;
  const stage = canvas();
  const selector = { select: () => selector, fields: () => selector, exec: cb => cb([{ node: stage, width: 200, height: 200 }]) };
  page.createSelectorQuery = () => selector;
  return page;
}
const tap = dataset => ({ currentTarget: { dataset } });
const touch = (x, y) => ({ touches: [{ x, y }], changedTouches: [{ x, y }], currentTarget: { offsetTop: 0, offsetLeft: 0 } });
async function pixel(file, x, y) {
  const image = await loadImage(file), ctx = canvas(image.width, image.height).getContext('2d');
  ctx.drawImage(image, 0, 0);
  return Array.from(ctx.getImageData(x, y, 1, 1).data);
}
function solid(w, h, color) {
  const node = canvas(w, h), ctx = node.getContext('2d');
  ctx.fillStyle = color; ctx.fillRect(0, 0, w, h); return node;
}

test('annotation imports, paints all tool types, undoes/redoes, checks text and delivers a flattened PNG', async t => {
  const state = platform(t), page = screenPage('annotate');
  state.chosen = [source(solid(200, 200, '#f5fbfa')).path]; await page.choose();
  for (const [i, tool] of annotation.modes.entries()) {
    page.select(tap({ mode: tool.id }));
    if (tool.id === 'text') page.input({ detail: { value: 'Check' } });
    page.start(touch(12, 12 + 30 * i)); page.move(touch(65, 30 + 30 * i)); page.end(touch(65, 30 + 30 * i));
  }
  assert.equal(page.data.count, 5); page.undo(); assert.equal(page.data.count, 4); page.redo();
  state.rejectText = true; await page.generate(); assert.equal(page.data.result, null);
  state.rejectText = false; await page.generate(); assert.ok(page.data.result, page.data.error);
  const file = page.data.result.path;
  const rendered = await loadImage(file), inspected = canvas(200, 200).getContext('2d');
  inspected.drawImage(rendered, 0, 0);
  for (const [i, type] of annotation.modes.slice(0, 4).entries()) {
    const region = inspected.getImageData(4, 3 + i * 30, 68, 29).data;
    let redPixels = 0;
    for (let j = 0; j < region.length; j += 4) if (region[j] > 180 && region[j + 1] < 155) redPixels++;
    assert.ok(redPixels >= 5, type.id + ' must affect the exported image');
  }
  assert.deepEqual(await pixel(file, 20, 140), [22, 22, 24, 255]);
  assert.deepEqual(await pixel(file, 100, 100), [245, 251, 250, 255]);
  assert.deepEqual(state.text, ['Check', 'Check']);
  await page.deliver(tap({})); await page.deliver(tap({ action: 'share' }));
  assert.deepEqual(state.saved, [file]); assert.deepEqual(state.shared, [file]);
  page.undo(); assert.equal(page.data.result, null); assert.equal(fs.existsSync(file), false);
  page.onUnload();
});

function conversation() {
  const world = canvas(256, 400), ctx = world.getContext('2d');
  for (let y = 0; y < world.height; y++) {
    for (let x = 0; x < 16; x++) {
      const v = ((y + 17) * (x + 13) * 73 ^ (y * y + 19 * x)) % 226;
      ctx.fillStyle = 'rgb(' + v + ',' + (240 - v) + ',115)'; ctx.fillRect(x * 16, y, 16, 1);
    }
  }
  function shot(offset) {
    const node = solid(256, 200, '#333333'), ctx = node.getContext('2d');
    ctx.drawImage(world, 0, offset, 256, 170, 0, 16, 256, 170);
    ctx.fillStyle = '#799088'; ctx.fillRect(0, 186, 256, 14);
    return source(node);
  }
  return { world, shot };
}
test('chat page detects overlap through fixed bars, preserves every unique row and accepts manual seam edits', async t => {
  const state = platform(t), page = screenPage('stitch'), { shot } = conversation();
  const a = shot(0), b = shot(95); state.chosen = [a.path, b.path]; await page.choose();
  const seam = page.data.seam; assert.ok(seam.matched);
  assert.equal(seam.bottom, 14); assert.equal(seam.top, 91);
  assert.equal(page.data.layout.height, 295);
  await page.generate(); assert.ok(page.data.result, page.data.error);
  assert.deepEqual(await pixel(page.data.result.path, 18, 185), await pixel(a.path, 18, 185));
  assert.deepEqual(await pixel(page.data.result.path, 18, 186), await pixel(b.path, 18, 91));
  page.trim(tap({ key: 'top', step: -1 })); assert.equal(page.data.layout.height, 296);
  await page.arrange(tap({ direction: -1, index: 1 })); assert.equal(page.data.images[0].path, b.path);
  await page.arrange(tap({ direction: 'remove', index: 1 })); assert.equal(page.data.layout, null);
  page.onUnload();
});

test('blank or ambiguous overlaps preserve content and oversize manual cuts cannot export', async t => {
  const state = platform(t), page = screenPage('stitch');
  state.chosen = Array.from({ length: 3 }, () => source(solid(120, 200, '#fff')).path);
  await page.choose(); assert.equal(page.data.joins[0].matched, false); assert.equal(page.data.layout.height, 600);
  page.trim({ ...tap({ key: 'top' }), detail: { value: 180 } });
  page.selectJoin(tap({ index: 1 })); page.trim({ ...tap({ key: 'bottom' }), detail: { value: 25 } });
  assert.equal(page.data.layout, null); await page.generate(); assert.equal(page.data.result, null);
  page.trim({ ...tap({ key: 'bottom' }), detail: { value: 0 } });
  state.reject = true; await page.generate(); assert.equal(page.data.result, null);
  assert.equal(state.history.length, 0); assert.ok(state.deleted.length); page.onUnload();
});

test('stitch layout uniformly scales mixed widths within canvas limits with contiguous rows', () => {
  const images = [{ width: 1400, height: 4500 }, { width: 1080, height: 6000 }];
  const output = stitch.plan(images, [{ top: 700, bottom: 30 }]);
  assert.equal(output.height, 4096); assert.equal(output.strips[1].y, output.strips[0].height);
  assert.equal(output.strips[1].height + output.strips[1].y, output.height);
});

test('leaving during screenshot output moderation cleans the file without exposing it or writing history', async t => {
  const state = platform(t), page = screenPage('stitch');
  state.chosen = ['#fff', '#31995a'].map(color => source(solid(80, 90, color)).path); await page.choose();
  let release, reached;
  const reviewing = new Promise(resolve => { reached = resolve; });
  const pending = new Promise(resolve => { release = resolve; });
  safety.checkImages.mock.mockImplementation(async (files, options) => {
    if (options.sources) { reached(files[0].path); await pending; }
  });
  const work = page.generate(), file = await reviewing;
  page.onUnload(); release(); await work;
  assert.ok(!fs.existsSync(file)); assert.equal(page.data.result, null); assert.equal(state.history.length, 0);
});

test('an editor result opens in another image tool without a second picker and still runs import moderation', async t => {
  const state = platform(t), page = screenPage('annotate');
  const file = source(solid(200, 200, '#f5fbfa')).path;
  const run = page.run;
  let imported;
  page.run = function (...args) { imported = run.apply(this, args); return imported; };
  page.onLoad({ path: encodeURIComponent(file) });
  page.onReady();
  await imported;
  assert.equal(page.data.images[0].path, file);
  assert.deepEqual(state.checks, [[file]]);
  page.onUnload();
  assert.ok(fs.existsSync(file), 'destination must not delete the previous tool result');
});

test('scrolling chat with sparse message bubbles and a non-integer sampling offset keeps its messages', async t => {
  const state = platform(t), page = screenPage('stitch');
  const world = solid(720, 2500, '#ededed'), ctx = world.getContext('2d');
  for (let i = 0; i < 27; i++) {
    const y = i * 83 + 8, width = 175 + (i * 47 % 260), x = i % 2 ? 76 : 650 - width;
    ctx.fillStyle = i % 2 ? '#fff' : '#a1e66a'; ctx.fillRect(x, y, width, 57);
    ctx.fillStyle = '#262626'; ctx.font = '22px sans-serif'; ctx.fillText('Message ' + (i + 1) + ': ' + i * 439, x + 10, y + 34);
    ctx.fillStyle = 'rgb(' + (i * 29 % 255) + ',117,99)'; ctx.fillRect(i % 2 ? 12 : 658, y, 47, 47);
  }
  state.chosen = [0, 437].map(offset => {
    const node = solid(720, 1120, '#d7d7da'), screen = node.getContext('2d');
    screen.drawImage(world, 0, offset, 720, 960, 0, 88, 720, 960);
    return source(node).path;
  });
  await page.choose();
  assert.ok(page.data.seam.matched);
  assert.ok(Math.abs(page.data.layout.height - 1557) <= 4, 'scroll should add only the newly visible 437 pixels');
  page.onUnload();
});

function printPage() {
  const page = capture('pages/portrait/index');
  page.onLoad({ mode: 'idprint' }); page._resolveReady();
  page._work = canvas(); page._composite = canvas(); page.measureCanvas = () => {};
  return page;
}
test('print page exports the two reviewed PNGs at 300 dpi, selects the correct file and cleans both', async t => {
  const state = platform(t), page = printPage();
  await page.loadPath(source(solid(350, 550, '#15945d')).path);
  for (const [index, spec] of print.specs.entries()) {
    page.changePrint(tap({ key: 'specIndex', index })); await page.exportPrint();
    const result = page.data.result; assert.ok(result, page.data.error);
    assert.equal(result.width, spec.width); assert.equal(result.height, spec.height);
    assert.equal(result.sheet.width, 1800); assert.equal(result.sheet.height, 1200);
    assert.equal(print.cells(spec).length, index === 0 ? 10 : 8);
    const first = print.cells(spec)[0];
    assert.deepEqual(await pixel(result.sheet.path, first.x, first.y), [21, 148, 93, 255]);
    assert.deepEqual(await pixel(result.sheet.path, first.x - 4, first.y), [121, 121, 121, 255]);
    assert.deepEqual(await pixel(result.sheet.path, 0, 0), [255, 255, 255, 255]);
    for (const file of [result, result.sheet]) {
      const png = fs.readFileSync(file.path), pos = png.indexOf('pHYs');
      assert.ok(pos > 0); assert.equal(png.readUInt32BE(pos + 4), 11811); assert.equal(png[pos + 12], 1);
      assert.deepEqual(Buffer.from(print.withDensity(png)), png);
    }
    await page.saveResult(tap({ kind: 'sheet' })); await page.shareResult(tap({}));
    assert.equal(state.saved.at(-1), result.sheet.path); assert.equal(state.shared.at(-1), result.path);
  }
  const last = page.data.result; page.onUnload();
  assert.ok(!fs.existsSync(last.path) && !fs.existsSync(last.sheet.path));
});

test('print crop and edited background carry into both outputs and failed review never publishes a partial pair', async t => {
  const state = platform(t), page = printPage(), node = solid(400, 400, '#55cc77'), ctx = node.getContext('2d');
  ctx.fillStyle = '#cc4455'; ctx.fillRect(200, 0, 200, 400);
  await page.loadPath(source(node).path); page.manualCutout();
  page._editor.mask.fill(0, 0, 400 * 100); page.setBackground(tap({ color: '#438edb' }));
  page.changePrint({ ...tap({ key: 'cropZoom' }), detail: { value: 200 } });
  page.changePrint({ ...tap({ key: 'cropX' }), detail: { value: 100 } });
  page.changePrint({ ...tap({ key: 'cropY' }), detail: { value: 0 } });
  state.reject = true; await page.exportPrint(); assert.equal(page.data.result, null); assert.equal(state.history.length, 0);
  const failed = state.checks.at(-1); assert.equal(failed.length, 2); assert.ok(failed.every(file => !fs.existsSync(file)));
  state.reject = false; await page.exportPrint(); const result = page.data.result;
  assert.deepEqual(await pixel(result.path, 10, 10), [67, 142, 219, 255]);
  assert.deepEqual(await pixel(result.path, 10, 400), [204, 68, 85, 255]);
  const first = print.cells(print.specs[0])[0];
  assert.deepEqual(await pixel(result.sheet.path, first.x + 10, first.y + 10), [67, 142, 219, 255]);
  page.onUnload();
});

test('switching from cutout to print retains the selected photo, edited mask and background', async t => {
  platform(t);
  const page = printPage();
  page.switchPrintMode(tap({ mode: 'portrait' }));
  await page.loadPath(source(solid(350, 550, '#15945d')).path);
  page.manualCutout();
  page._editor.mask[0] = 0;
  page.setBackground(tap({ color: '#438edb' }));
  const { source: original } = page.data, editor = page._editor;
  page.switchPrintMode(tap({ mode: 'print' }));
  assert.equal(page.data.source, original);
  assert.equal(page._editor, editor);
  assert.equal(editor.mask[0], 0);
  assert.equal(page.data.background, '#438edb');
  await page.exportPrint();
  assert.ok(page.data.result && page.data.result.sheet, page.data.error);
  page.onUnload();
});
