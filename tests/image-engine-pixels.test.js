const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCanvas, Image, loadImage } = require('@napi-rs/canvas');
const { processImages, getImageInfo } = require('../miniprogram/utils/image-engine');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lightpic-pixels-'));
let sequence = 0;
test.after(() => { delete global.wx; fs.rmSync(directory, { recursive: true, force: true }); });

function nativePlatform() {
  const canvas = createCanvas(1, 1);
  canvas.createImage = () => new Image();
  const exports = [];
  global.wx = {
    getImageInfo({ src, success, fail }) {
      loadImage(src).then((image) => success({ path: src, width: image.width, height: image.height }), fail);
    },
    getFileInfo({ filePath, success, fail }) {
      fs.stat(filePath, (error, stat) => error ? fail(error) : success({ size: stat.size }));
    },
    getFileSystemManager() {
      return { unlink({ filePath, fail }) { fs.unlink(filePath, (error) => { if (error && fail) fail(error); }); } };
    },
    canvasToTempFilePath(options) {
      const output = path.join(directory, `output-${sequence++}.${options.fileType}`);
      const encode = options.fileType === 'png'
        ? options.canvas.encode('png')
        : options.canvas.encode('jpeg', Math.round(options.quality * 100));
      encode.then((buffer) => {
        fs.writeFileSync(output, buffer);
        exports.push({ path: output, bytes: buffer.length, quality: options.quality });
        options.success({ tempFilePath: output });
      }, options.fail);
    },
  };
  return { canvas, exports };
}

function fixture(name, width, height, pixel) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) image.data.set(pixel(x, y), (y * width + x) * 4);
  }
  context.putImageData(image, 0, 0);
  const file = path.join(directory, `${name}.png`);
  fs.writeFileSync(file, canvas.toBuffer('image/png'));
  return { path: file, width, height, size: fs.statSync(file).size, name, id: name };
}

async function pixels(file) {
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  return { width: image.width, height: image.height, data: context.getImageData(0, 0, image.width, image.height).data };
}

function rgba(image, x, y) {
  return Array.from(image.data.slice((y * image.width + x) * 4, (y * image.width + x + 1) * 4));
}

function assertPixelsEqual(actual, expected) {
  assert.equal(actual.length, expected.length);
  const mismatch = actual.findIndex((value, index) => value !== expected[index]);
  assert.equal(mismatch, -1, `pixel byte ${mismatch}: actual=${actual[mismatch]}, expected=${expected[mismatch]}`);
}

const colors = [[223, 54, 64], [42, 162, 86], [54, 98, 212], [234, 179, 47], [143, 74, 178], [30, 170, 182], [237, 108, 52], [122, 181, 54], [219, 93, 150]];
const nineColors = fixture('nine-colors', 301, 203, (x, y) => {
  const row = Math.min(2, Math.floor(y * 3 / 203));
  const column = Math.min(2, Math.floor(x * 3 / 301));
  return colors[row * 3 + column].concat(255);
});

test('native PNG: nine odd-sized tiles reconstruct all source pixels exactly', { timeout: 60000 }, async () => {
  const { canvas } = nativePlatform();
  const results = await processImages(canvas, [nineColors], { tool: 'grid', format: 'png' });
  assert.equal(results.length, 9);
  const reconstructed = createCanvas(nineColors.width, nineColors.height);
  const context = reconstructed.getContext('2d');
  for (let index = 0; index < results.length; index += 1) {
    const column = index % 3;
    const row = Math.floor(index / 3);
    const image = await loadImage(results[index].path);
    context.drawImage(image, Math.floor(column * 301 / 3), Math.floor(row * 203 / 3));
    assert.equal(results[index].size, fs.statSync(results[index].path).size);
  }
  const original = await pixels(nineColors.path);
  assertPixelsEqual(context.getImageData(0, 0, 301, 203).data, original.data);
});

test('native PNG: all quarter turns and flips retain the exact expected pixel positions', { timeout: 60000 }, async () => {
  const source = fixture('orientation', 17, 11, (x, y) => [x * 13, y * 21, (x * 7 + y * 5) % 256, 255]);
  const original = await pixels(source.path);
  const { canvas } = nativePlatform();
  for (const rotation of [0, 90, 180, 270]) {
    for (const flipX of [false, true]) {
      for (const flipY of [false, true]) {
        const [result] = await processImages(canvas, [source], { tool: 'convert', format: 'png', rotation, flipX, flipY });
        const actual = await pixels(result.path);
        assert.equal(actual.width, rotation % 180 ? 11 : 17);
        assert.equal(actual.height, rotation % 180 ? 17 : 11);
        for (let y = 0; y < source.height; y += 1) {
          for (let x = 0; x < source.width; x += 1) {
            const fx = flipX ? source.width - 1 - x : x;
            const fy = flipY ? source.height - 1 - y : y;
            const position = rotation === 90 ? [source.height - 1 - fy, fx]
              : rotation === 180 ? [source.width - 1 - fx, source.height - 1 - fy]
                : rotation === 270 ? [fy, source.width - 1 - fx] : [fx, fy];
            assert.deepEqual(rgba(actual, ...position), rgba(original, x, y), `rotation=${rotation}, flipX=${flipX}, flipY=${flipY}, source=${x},${y}`);
          }
        }
      }
    }
  }
});

test('native PNG: landscape and portrait collage cells cover without stretching', { timeout: 60000 }, async () => {
  const landscape = fixture('landscape', 301, 203, (x, y) => [x % 256, y % 256, 80, 255]);
  const portrait = fixture('portrait', 203, 301, (x, y) => [50, x % 256, y % 256, 255]);
  const originals = [await pixels(landscape.path), await pixels(portrait.path)];
  const { canvas } = nativePlatform();
  const [result] = await processImages(canvas, [landscape, portrait], { tool: 'collage', format: 'png', columns: 2, gap: 0, width: 406 });
  const actual = await pixels(result.path);
  assert.equal(actual.width, 406);
  assert.equal(actual.height, 203);
  for (let y = 0; y < 203; y += 1) {
    for (let x = 0; x < 203; x += 1) {
      assert.deepEqual(rgba(actual, x, y), rgba(originals[0], x + 49, y));
      assert.deepEqual(rgba(actual, x + 203, y), rgba(originals[1], x, y + 49));
    }
  }
});

test('native PNG: a three-image collage fills the last row and keeps only intentional gaps', { timeout: 60000 }, async () => {
  const first = fixture('collage-red', 135, 135, () => [230, 20, 40, 255]);
  const second = fixture('collage-green', 135, 135, () => [20, 180, 60, 255]);
  const third = fixture('collage-last-row', 280, 135, (x, y) => [x % 256, y, 160, 255]);
  const original = await pixels(third.path);
  const { canvas } = nativePlatform();
  const [result] = await processImages(canvas, [first, second, third], { tool: 'collage', format: 'png', columns: 2, gap: 10, width: 300 });
  const actual = await pixels(result.path);
  assert.equal(actual.width, 300);
  assert.equal(actual.height, 300);
  assert.deepEqual(rgba(actual, 20, 20), [230, 20, 40, 255]);
  assert.deepEqual(rgba(actual, 200, 20), [20, 180, 60, 255]);
  assert.deepEqual(rgba(actual, 150, 20), [255, 255, 255, 255]);
  assert.deepEqual(rgba(actual, 150, 150), [255, 255, 255, 255]);
  for (let y = 0; y < 135; y += 1) {
    for (let x = 0; x < 280; x += 1) {
      assert.deepEqual(rgba(actual, x + 10, y + 155), rgba(original, x, y));
    }
  }
});

test('native PNG retains alpha while JPEG paints the requested opaque background', { timeout: 60000 }, async () => {
  const source = fixture('transparent', 100, 100, (x, y) => x >= 30 && x < 70 && y >= 30 && y < 70 ? [240, 30, 40, 255] : [0, 0, 0, 0]);
  const { canvas } = nativePlatform();
  const [png] = await processImages(canvas, [source], { tool: 'convert', format: 'png', background: '#20b060' });
  const [jpg] = await processImages(canvas, [source], { tool: 'convert', format: 'jpg', background: '#20b060', quality: 100 });
  const pngPixels = await pixels(png.path);
  const jpgPixels = await pixels(jpg.path);
  assert.deepEqual(rgba(pngPixels, 5, 5), [0, 0, 0, 0]);
  const jpegBackground = rgba(jpgPixels, 5, 5);
  [32, 176, 96].forEach((value, index) => assert.ok(Math.abs(jpegBackground[index] - value) <= 3));
  assert.equal(jpegBackground[3], 255);
  assert.deepEqual(rgba(pngPixels, 50, 50), [240, 30, 40, 255]);
});

test('native watermark changes real pixels and opacity zero leaves the image unchanged', { timeout: 60000 }, async () => {
  const source = fixture('watermark-base', 400, 260, () => [15, 45, 70, 255]);
  const { canvas } = nativePlatform();
  const [visible] = await processImages(canvas, [source], { tool: 'watermark', format: 'png', watermarkText: 'LightPic', fontSize: 42, opacity: 80, angle: -30, watermarkPosition: 'center' });
  const [invisible] = await processImages(canvas, [source], { tool: 'watermark', format: 'png', watermarkText: 'LightPic', opacity: 0 });
  const original = await pixels(source.path);
  const visiblePixels = await pixels(visible.path);
  const invisiblePixels = await pixels(invisible.path);
  assertPixelsEqual(invisiblePixels.data, original.data);
  let changed = 0;
  for (let index = 0; index < original.data.length; index += 4) {
    if (visiblePixels.data[index] !== original.data[index]) changed += 1;
  }
  assert.ok(changed > 100, `expected visible watermark pixels, got ${changed}`);
  assert.ok(changed < source.width * source.height / 3);
});

test('native JPEG compression meets the byte target measured from the encoded file', { timeout: 60000 }, async () => {
  let random = 1337;
  const source = fixture('photo-noise', 900, 620, () => {
    const channels = [];
    for (let index = 0; index < 3; index += 1) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      channels.push(random >>> 24);
    }
    return channels.concat(255);
  });
  const { canvas, exports } = nativePlatform();
  const targetKB = 35;
  const [result] = await processImages(canvas, [source], { tool: 'compress', format: 'jpg', quality: 92, targetKB });
  assert.equal(result.size, fs.statSync(result.path).size);
  assert.ok(result.size <= targetKB * 1024, `actual ${result.size} exceeds target ${targetKB * 1024}`);
  assert.equal(result.warning, undefined);
  assert.ok(exports.length > 2);
  const decoded = await pixels(result.path);
  assert.equal(decoded.width, result.width);
  assert.equal(decoded.height, result.height);
  assert.ok(decoded.data.some((value, index) => index % 4 !== 3 && value !== 0));
  const metadata = await getImageInfo(result.path);
  assert.equal(metadata.size, result.size);
});
