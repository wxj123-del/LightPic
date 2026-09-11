const test = require('node:test');
const assert = require('node:assert/strict');
const { createCanvas } = require('@napi-rs/canvas');
const { COLORS, getPalette } = require('../miniprogram/data/bead-palette');
const { createPattern, inventory, BeadEditor, settings, fitGrid, validatePattern } = require('../miniprogram/utils/bead-pattern');
const { exportSheets, drawSheet, drawGrid, ink } = require('../miniprogram/utils/bead-renderer');

const color = (code) => COLORS.find((item) => item.code === code);
const pattern = (width, height, cells) => ({ width, height, palette: 'mard291', cells });
const rgba = (list) => new Uint8ClampedArray(list.flatMap((code) => code ? color(code).rgb.concat(255) : [249, 111, 11, 0]));

test('MARD palette uses unique real codes, exact family boundaries and reference RGB', () => {
  assert.equal(COLORS.length, 291); assert.equal(getPalette('mard221').length, 221);
  assert.equal(new Set(COLORS.map((item) => item.code)).size, 291);
  assert.deepEqual([COLORS[220].code, COLORS[221].code, COLORS[290].code], ['M15', 'P1', 'ZG8']);
  assert.equal(color('H7').hex, '#000000'); assert.equal(color('H2').hex, '#FEFFFF');
  assert.equal(color('F14').hex, '#FFA9AD'); assert.equal(color('C13').hex, '#CDE8FF');
});

test('exact source colors remain stable and transparent cells are excluded from the bill', () => {
  const result = createPattern(rgba(['H7', 'H7', 'H2', null, 'F14', 'C13']), { width: 3, height: 2 });
  assert.deepEqual(result.cells, ['H7', 'H7', 'H2', null, 'F14', 'C13'].map((code) => code ? color(code).id : -1));
  assert.equal(inventory(result).reduce((sum, item) => sum + item.count, 0), 5);
  const empty = createPattern(rgba([null]), { width: 1, height: 1 });
  assert.deepEqual(empty.cells, [-1]); assert.deepEqual(inventory(empty), []);
});

test('white removal only floods edge-connected near-white regions, preserving interior whites', () => {
  const list = [null, 'H2', 'H2', 'H2', 'H2', 'H2', 'H7', 'H7', 'H7', 'H2',
    'H2', 'H7', 'H2', 'H7', 'H2', 'H2', 'H7', 'H7', 'H7', 'H2', 'H2', 'H2', 'H2', 'H2', 'H2'];
  const result = createPattern(rgba(list), { width: 5, height: 5, removeWhite: true });
  assert.equal(result.cells[12], color('H2').id);
  assert.equal(result.cells.filter((id) => id !== -1).length, 9);
  assert.equal(result.cells[0], -1); assert.equal(result.cells[24], -1);
});

test('median cut enforces the color limit; stronger merging never increases the color count', () => {
  const pixels = new Uint8ClampedArray(128 * 80 * 4);
  for (let i = 0; i < pixels.length; i += 4) { pixels.set([(i * 3) % 256, (i / 13) % 256, (i / 23) % 256, 255], i); }
  for (const limit of [2, 8, 24, 64]) {
    const options = { width: 128, height: 80, maxColors: limit, palette: 'mard291' };
    const base = createPattern(pixels, options); const merged = createPattern(pixels, { ...options, merge: 80 });
    assert.ok(inventory(base).length <= limit);
    assert.ok(inventory(merged).length <= inventory(base).length);
    assert.equal(inventory(base).reduce((sum, item) => sum + item.count, 0), 128 * 80);
    assert.ok(base.cells.every((id) => id >= 0 && id < 291));
  }
});

test('dimensions preserve aspect ratio within one cell, bound extreme sources, and reject invalid options', () => {
  assert.deepEqual(fitGrid(1200, 800, 'width', 64), { width: 64, height: 43 });
  assert.deepEqual(fitGrid(1, 100000, 'width', 64), { width: 1, height: 160 });
  assert.deepEqual(fitGrid(300, 100, 'height', 96), { width: 160, height: 53 });
  for (const options of [{ width: '' }, { height: 161 }, { width: 1.1 }, { maxColors: 1 }, { merge: 81 }, { palette: 'invented' }]) assert.throws(() => settings(options));
  assert.throws(() => createPattern([], { width: 2, height: 2 }));
  assert.throws(() => validatePattern(pattern(2, 2, [0])));
  assert.throws(() => validatePattern(pattern(1, 1, [291])));
});

test('a complete brush stroke is one undo; erasing, replacing and redo keep the bill exact', () => {
  const original = pattern(3, 2, [1, 1, 2, 3, -1, 4]); const editor = new BeadEditor(original);
  editor.paint(0, 2); editor.paint(1, 2); editor.paint(0, 3); editor.commit();
  assert.deepEqual(original.cells, [1, 1, 2, 3, -1, 4]);
  assert.equal(editor.undoStack.length, 1); assert.equal(inventory(editor.pattern).find((item) => item.id === 2).count, 2);
  editor.undo(); assert.deepEqual(editor.pattern.cells, original.cells);
  editor.redo(); assert.deepEqual(editor.pattern.cells, [3, 2, 2, 3, -1, 4]);
  editor.replace(3, -1); assert.equal(inventory(editor.pattern).reduce((n, item) => n + item.count, 0), 3);
  editor.undo(); assert.deepEqual(editor.pattern.cells, [3, 2, 2, 3, -1, 4]);
  editor.paint(5, -1); editor.commit(); assert.equal(editor.redo(), false);
  assert.equal(editor.paint(-1, 1), false); assert.equal(editor.paint(99, 1), false); assert.equal(editor.paint(0, 999), false);
});

test('no-op changes do not fill undo history, which remains bounded', () => {
  const editor = new BeadEditor(pattern(1, 1, [0]));
  editor.paint(0, 1); editor.paint(0, 0); assert.equal(editor.commit(), false);
  assert.equal(editor.replace(0, 0), false);
  for (let i = 0; i < 60; i++) { editor.paint(0, (i + 1) % 2); editor.commit(); }
  assert.equal(editor.undoStack.length, 40);
});

test('40-cell tile partitions cover odd dimensions without missing or duplicating cells', () => {
  for (const [width, height] of [[78, 96], [160, 160], [1, 160], [160, 1], [1, 1]]) {
    const p = pattern(width, height, Array(width * height).fill(color('H7').id));
    const sheets = exportSheets(p, true); const visits = new Uint8Array(width * height);
    for (const sheet of sheets) {
      assert.ok(sheet.width <= 4096 && sheet.height <= 4096 && sheet.width * sheet.height <= 12000000);
      if (sheet.kind !== 'tile') continue;
      for (let y = sheet.startY; y < sheet.startY + sheet.gridHeight; y++) for (let x = sheet.startX; x < sheet.startX + sheet.gridWidth; x++) visits[y * width + x]++;
    }
    if (width > 40 || height > 40) assert.ok(visits.every((count) => count === 1));
    assert.equal(sheets.at(-1).kind, 'materials');
  }
});

test('the material list includes all 291 colors across bounded pages, with the correct global totals', () => {
  const p = pattern(97, 3, COLORS.map((item) => item.id)); const sheets = exportSheets(p, false);
  const items = sheets.filter((sheet) => sheet.kind === 'materials').flatMap((sheet) => sheet.items);
  assert.equal(items.length, 291); assert.equal(new Set(items.map((item) => item.code)).size, 291);
  assert.equal(items.reduce((sum, item) => sum + item.count, 0), 291);
});

test('rendered cells use the real palette, contrasting labels and blank markers', () => {
  const p = pattern(2, 2, [color('H7').id, color('H2').id, color('F14').id, -1]);
  const canvas = createCanvas(160, 160); const ctx = canvas.getContext('2d');
  drawGrid(ctx, p, { x: 30, y: 30, cell: 40 });
  const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data).slice(0, 3);
  assert.deepEqual(pixel(35, 35), [0, 0, 0]); assert.deepEqual(pixel(75, 35), [254, 255, 255]);
  assert.deepEqual(pixel(35, 75), [255, 169, 173]); assert.deepEqual(pixel(75, 75), [255, 255, 255]);
  const label = ctx.getImageData(42, 42, 16, 16).data;
  assert.ok(Array.from(label).filter((_, i) => i % 4 === 0).some((v) => v > 100), 'black cell must have a visible light label');
  assert.equal(ink([0, 0, 0]), '#ffffff'); assert.equal(ink([255, 255, 255]), '#111111');
});

test('export uses global coordinates and unaffected color data even after highlighting the preview', () => {
  const p = pattern(41, 1, Array(41).fill(color('F14').id));
  const sheet = exportSheets(p, true).find((item) => item.kind === 'tile' && item.startX === 40);
  const canvas = createCanvas(sheet.width, sheet.height); const ctx = canvas.getContext('2d');
  const labels = []; const original = ctx.fillText.bind(ctx); ctx.fillText = (text, ...args) => { labels.push(text); original(text, ...args); };
  drawSheet(ctx, p, sheet);
  assert.ok(labels.includes('41')); assert.ok(labels.includes('列 41-41 / 行 1-1'));
  assert.ok(labels.includes('F14')); assert.ok(labels.some((text) => text.includes('41 颗')));
});
