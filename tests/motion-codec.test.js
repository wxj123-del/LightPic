const test = require('node:test');
const assert = require('node:assert/strict');
const { GifWriter } = require('../miniprogram/vendor/omggif');
const codec = require('../miniprogram/utils/motion-codec');

function makeGif(frames, width = 2, height = 1) {
  const bytes = new Uint8Array(65536);
  const writer = new GifWriter(bytes, width, height, { palette: [0, 0xff0000, 0x00ff00, 0x0000ff], loop: 0 });
  for (const frame of frames) writer.addFrame(frame.x || 0, frame.y || 0, frame.width || width, frame.height || height,
    frame.pixels, { delay: 10, disposal: 1, ...frame.options });
  return bytes.slice(0, writer.end());
}

test('motion settings enforce clip bounds, supported modes and bounded frame counts', () => {
  const source = { duration: 60 };
  assert.equal(codec.settings(source, { start: 50, duration: 10, fps: 15 }).frameCount, 150);
  for (const values of [{ start: -1 }, { start: 59, duration: 3 }, { duration: 11 }, { duration: NaN },
    { fps: 120 }, { edge: 1920 }, { background: 'red' }, { duration: .2, fps: 5 }]) {
    assert.throws(() => codec.settings(source, values));
  }
});

test('motion output sizes preserve aspect and use even MP4 dimensions', () => {
  assert.deepEqual(codec.outputSize(1920, 1080, 480), { width: 480, height: 270 });
  assert.deepEqual(codec.outputSize(1920, 1080, 480, 'right'), { width: 270, height: 480 });
  assert.deepEqual(codec.outputSize(101, 51, 480, 'up', true), { width: 100, height: 50 });
});

test('RGBA rotation, mirror and alpha compositing retain the intended pixels', () => {
  const frame = { width: 2, height: 1, data: new Uint8Array([255,0,0,255, 0,255,0,255]) };
  assert.deepEqual(Array.from(codec.resizeRGBA(frame, { width: 1, height: 2 }, 'right')), Array.from(frame.data));
  assert.deepEqual(Array.from(codec.resizeRGBA(frame, { width: 1, height: 2 }, 'left')), [0,255,0,255, 255,0,0,255]);
  assert.deepEqual(Array.from(codec.resizeRGBA(frame, { width: 2, height: 1 }, 'up-mirrored')), [0,255,0,255, 255,0,0,255]);
  assert.deepEqual(Array.from(codec.resizeRGBA({ width: 1, height: 1, data: new Uint8Array([255,0,0,128]) }, { width: 1, height: 1 }, 'up', '#ffffff')), [255,127,127,255]);
});

test('GIF composition handles transparent patches, restore-background and restore-previous disposal', () => {
  const gif = codec.readGif(makeGif([
    { pixels: [1,1] },
    { x: 0, width: 1, pixels: [2], options: { disposal: 2, transparent: 0 } },
    { x: 1, width: 1, pixels: [3], options: { disposal: 3, transparent: 0 } },
    { x: 0, width: 1, pixels: [2], options: { transparent: 0 } },
  ]));
  const iterator = codec.gifFrames(gif);
  assert.deepEqual(Array.from(iterator.next().data), [255,0,0,255, 255,0,0,255]);
  assert.deepEqual(Array.from(iterator.next().data), [0,255,0,255, 255,0,0,255]);
  assert.deepEqual(Array.from(iterator.next().data), [0,0,0,0, 0,0,255,255]);
  assert.deepEqual(Array.from(iterator.next().data), [0,255,0,255, 255,0,0,255]);
  assert.equal(iterator.next(), null);
});

test('GIF sampling follows unequal frame delays and holds the previous image until its end', () => {
  const gif = codec.readGif(makeGif([{ pixels: [1,1], options: { delay: 10 } }, { pixels: [2,2], options: { delay: 30 } }]));
  const iterator = codec.gifFrames(gif);
  assert.equal(gif.duration, .4);
  assert.deepEqual(Array.from(iterator.at(99).data.slice(0, 4)), [255,0,0,255]);
  assert.deepEqual(Array.from(iterator.at(100).data.slice(0, 4)), [0,255,0,255]);
  assert.deepEqual(Array.from(iterator.at(399).data.slice(0, 4)), [0,255,0,255]);
});

test('GIF encoder round-trips every frame and distributes 15fps delays without timing drift', () => {
  const options = codec.settings({ duration: 10 }, { duration: 10, fps: 15 });
  const writer = codec.gifWriter({ width: 2, height: 1 }, options);
  for (let i = 0; i < 150; i++) writer.write(new Uint8Array(i % 2 ? [0,255,0,255,0,255,0,255] : [255,0,0,255,255,0,0,255]));
  const gif = codec.readGif(writer.finish());
  assert.equal(gif.frames.length, 150); assert.equal(gif.duration, 10); assert.equal(gif.reader.loopCount(), 0);
  const frames = codec.gifFrames(gif);
  for (let i = 0; i < 150; i++) assert.deepEqual(Array.from(frames.next().data.slice(0,4)), i % 2 ? [0,255,0,255] : [255,0,0,255]);
});

test('one-shot GIFs preserve the clip duration and omit the infinite-loop extension', () => {
  const options = codec.settings({ duration: 1 }, { duration: .25, fps: 10, loop: false });
  const writer = codec.gifWriter({ width: 2, height: 1 }, options);
  for (let i = 0; i < options.frameCount; i++) writer.write(new Uint8Array([0,0,0,255,255,255,255,255]));
  const gif = codec.readGif(writer.finish());
  assert.equal(gif.duration, .25); assert.equal(gif.reader.loopCount(), null);
});

test('GIF parsing rejects static, oversized, truncated and out-of-bounds inputs', () => {
  assert.throws(() => codec.readGif(new Uint8Array(5)));
  assert.throws(() => codec.readGif(makeGif([{ pixels: [1,1] }])));
  const bytes = makeGif([{ pixels: [1,1] }, { pixels: [2,2] }]);
  assert.throws(() => codec.readGif(bytes, bytes.length - 1));
  assert.throws(() => codec.readGif(bytes.slice(0,-1)));
  const oversized = bytes.slice(); oversized[6] = 255; oversized[7] = 255; oversized[8] = 255; oversized[9] = 255;
  assert.throws(() => codec.readGif(oversized));
  const malformed = makeGif([{ pixels: [1,1] }, { x: 1, width: 2, pixels: [2,2] }]);
  assert.throws(() => codec.readGif(malformed));
  const expensive = makeGif(Array.from({ length: 100 }, () => ({ width: 1, height: 1, pixels: [1] })), 1000, 1000);
  assert.throws(() => codec.readGif(expensive), /画面过多/);
});

