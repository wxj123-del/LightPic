const test = require('node:test');
const assert = require('node:assert/strict');
const { prepareInput, resizeMask, originalMask, composite, readAlpha, MaskEditor } = require('../miniprogram/utils/portrait-mask');
const raster = (width, height, color = [100, 50, 200, 255]) => ({ width, height, data: new Uint8ClampedArray(Array.from({ length: width * height }, () => color).flat()) });

test('preprocessing is RGB in NCHW, scales by 255, fills transparency white and covers extreme aspect ratios', () => {
  const r = raster(2, 1); r.data.set([255, 0, 0, 255, 0, 0, 255, 0]);
  const input = prepareInput(r); assert.equal(input.length, 3 * 256 * 256);
  assert.equal(input[0], 1); assert.equal(input[65536], 0); assert.equal(input[131072], 0);
  assert.equal(input[255], 1); assert.equal(input[65536 + 255], 1); assert.equal(input[131072 + 255], 1);
  assert.ok(Math.abs(input[65536 + 128] - 0.5) < 0.02);
  assert.equal(prepareInput(raster(1, 1280)).length, input.length);
});
test('alpha outputs reject wrong layouts, missing tensors, nonfinite and out-of-range values', () => {
  const tensor = { type: 'float32', shape: [1, 1, 256, 256], data: new Float32Array(65536).fill(0.8).buffer };
  assert.equal(readAlpha(tensor).length, 65536);
  for (const bad of [null, { ...tensor, shape: [1, 256, 256, 1] }, { ...tensor, type: 'int8' }, { ...tensor, data: new Float32Array(1).buffer },
    { ...tensor, data: new Float32Array(65536).fill(NaN) }, { ...tensor, data: new Float32Array(65536).fill(2) }]) assert.throws(() => readAlpha(bad));
});
test('mask interpolation preserves original transparency without squaring the source alpha', () => {
  const r = raster(2, 2, [100, 50, 200, 128]); const values = new Float32Array(65536).fill(0.5);
  const mask = resizeMask(values, r); assert.deepEqual(Array.from(mask), [64, 64, 64, 64]);
  assert.deepEqual(Array.from(composite(r, mask).slice(0, 4)), [100, 50, 200, 64]);
  assert.deepEqual(Array.from(composite(r, mask, '#ffffff').slice(0, 4)), [216, 204, 241, 255]);
  r.data[3] = 0; assert.equal(resizeMask(values, r)[0], 0);
});
test('flat or invalid rasters fail before allocations; background input is validated', () => {
  assert.throws(() => prepareInput(raster(0, 1))); assert.throws(() => prepareInput({ width: 1281, height: 1, data: [] }));
  assert.throws(() => composite(raster(1, 1), new Uint8Array(2)));
  assert.throws(() => composite(raster(1, 1), new Uint8Array(1), 'transparent'));
});
test('soft brush edits form one undo, restoration respects source transparency, history stays bounded', () => {
  const r = raster(30, 20); r.data[3] = 0;
  const editor = new MaskEditor(r, originalMask(r));
  editor.brush(10, 10, 5, false); editor.brush(12, 10, 5, false); assert.equal(editor.commit(), true);
  assert.equal(editor.undoStack.length, 1); assert.equal(editor.mask[10 * 30 + 10], 0);
  editor.undo(); assert.equal(editor.mask[10 * 30 + 10], 255); editor.redo(); assert.equal(editor.mask[10 * 30 + 10], 0);
  editor.brush(0, 0, 4, true); editor.commit(); assert.equal(editor.mask[0], 0);
  for (let i = 0; i < 20; i++) { editor.brush(10, 10, 5, !!(i % 2)); editor.commit(); }
  assert.equal(editor.undoStack.length, 8); assert.equal(editor.redoStack.length, 0);
});
test('empty brush changes do not create undo records, and all edges remain in bounds', () => {
  const r = raster(4, 4); const editor = new MaskEditor(r, originalMask(r));
  editor.brush(NaN, 0, 2, false); editor.brush(-100, -100, 1, false); editor.brush(2, 2, 0, false);
  assert.equal(editor.commit(), false); assert.equal(editor.undo(), false);
  editor.brush(0, 0, 10, false); editor.commit(); assert.ok(editor.mask.every((v) => v === 0));
  editor.undo(); assert.ok(editor.mask.every((v) => v === 255));
});
