const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createCanvas, Image, loadImage } = require('@napi-rs/canvas');
const { processImages, processWorkflow, getImageInfo, renderPixelatedPreview, readPortraitRaster, renderCanvasImage,renderToolPreview,readImagePixel } = require('../miniprogram/utils/image-engine');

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
test('color adjustments write actual RGB values, preserve alpha and share the preview renderer',async()=>{
  const {canvas}=nativePlatform(),source=fixture('adjustments',4,2,()=>[50,100,150,255]);
  for(const [values,expected] of [[{brightness:20},[101,151,201,255]],[{saturation:-100},[93,93,93,255]],[{warmth:100},[80,100,120,255]],[{filter:'invert'},[205,155,105,255]]]){
    const result=(await processImages(canvas,[source],{tool:'adjust',format:'png',...values}))[0];
    assert.deepEqual(rgba(await pixels(result.path),0,0),expected);
    await renderToolPreview(canvas,source,{tool:'adjust',format:'png',...values});
    assert.deepEqual(Array.from(canvas.getContext('2d').getImageData(0,0,1,1).data),expected);
  }
  const alpha=fixture('adjust-alpha',2,2,()=>[100,50,0,128]);
  const output=(await processImages(canvas,[alpha],{tool:'adjust',format:'png',brightness:20}))[0];
  assert.equal(rgba(await pixels(output.path),0,0)[3],128);
});

test('new filters differ in color and match live preview and export', async () => {
  const { canvas } = nativePlatform();
  const source = fixture('filter-presets', 8, 6, (x, y) => [80 + x, 110 + y, 155 - y, 255]);
  const variants = new Set();
  for (const filter of ['warm', 'cool', 'soft', 'vivid']) {
    const options = { tool: 'adjust', format: 'png', filter };
    const [result] = await processImages(canvas, [source], options);
    await renderToolPreview(canvas, source, options);
    const output = await pixels(result.path);
    assertPixelsEqual(output.data, canvas.getContext('2d').getImageData(0, 0, 8, 6).data);
    variants.add(rgba(output, 0, 0).join(','));
  }
  assert.equal(variants.size, 4);
  await assert.rejects(processImages(canvas, [source], { tool: 'adjust', filter: 'unknown' }), /滤镜无效/);
});

test('auto enhance meters each batch image independently and retains pixel opacity', async () => {
  const { canvas } = nativePlatform();
  const dark = fixture('auto-dark', 5, 4, x => [45, 50, 55, x === 0 ? 0 : 255]);
  const bright = fixture('auto-bright', 5, 4, () => [225, 230, 235, 255]);
  const options = { tool: 'adjust', format: 'png', autoEnhance: true };
  const results = await processImages(canvas, [dark, bright], options);
  const shadows = await pixels(results[0].path), highlights = await pixels(results[1].path);
  assert.equal(rgba(shadows, 0, 0)[3], 0);
  assert.ok(rgba(shadows, 2, 0)[1] > 50);
  assert.ok(rgba(highlights, 2, 0)[1] < 230);
  await renderToolPreview(canvas, dark, options);
  assertPixelsEqual(shadows.data, canvas.getContext('2d').getImageData(0, 0, 5, 4).data);
});

test('local repair reconstructs a simple gradient including selections touching an edge', async () => {
  const { canvas } = nativePlatform();
  const gradient = (x, y) => [40 + 4 * x, 80 + 3 * y, 135, 255];
  for (const x of [0, 4]) {
    const crop = { x, y: 3, width: 5, height: 4 };
    const edited = (col, row) => col >= x && col < x + 5 && row >= 3 && row < 7;
    const source = fixture('repair-' + x, 16, 12, (col, row) => edited(col, row) ? [255, 255, 255, 255] : gradient(col, row));
    const options = { tool: 'redact', format: 'png', redactMode: 'repair', crop };
    const [result] = await processImages(canvas, [source], options);
    assert.match(result.label, /去水印/);
    const output = await pixels(result.path);
    await renderToolPreview(canvas, source, options);
    assertPixelsEqual(output.data, canvas.getContext('2d').getImageData(0, 0, 16, 12).data);
    for (let row = 0; row < 12; row++) for (let col = 0; col < 16; col++) {
      const actual = rgba(output, col, row), expected = gradient(col, row);
      if (!edited(col, row) || x > 0) assert.deepEqual(actual, expected);
      else assert.ok(actual.every((value, n) => Math.abs(value - expected[n]) < 12), 'repair near an edge should keep the gradient');
    }
    await assert.rejects(processImages(canvas, [source], { ...options, crop: { x: 0, y: 0, width: 16, height: 12 } }), /保留周围背景/);
  }
});

test('local redaction changes only the selected area and solid coverage includes scaled boundary pixels',async()=>{
  const {canvas}=nativePlatform(),source=fixture('redaction',8,4,(x)=>[x*20,80,160,255]);
  const result=(await processImages(canvas,[source],{tool:'redact',format:'png',redactMode:'solid',color:'#000000',crop:{x:2,y:1,width:3,height:2}}))[0];
  const image=await pixels(result.path);
  for(let y=0;y<4;y++)for(let x=0;x<8;x++)assert.deepEqual(rgba(image,x,y),x>=2&&x<5&&y>=1&&y<3?[0,0,0,255]:[x*20,80,160,255]);
  const mosaic=(await processImages(canvas,[source],{tool:'redact',format:'png',pixelSize:4,crop:{x:2,y:1,width:4,height:2}}))[0];
  const masked=await pixels(mosaic.path);assert.deepEqual(rgba(masked,2,1),rgba(masked,5,2));assert.deepEqual(rgba(masked,0,0),[0,80,160,255]);
  const large=fixture('redact-scaled',5001,4,x=>x===1?[255,0,0,255]:[255,255,255,255]);
  const scaled=await pixels((await processImages(canvas,[large],{tool:'redact',format:'png',redactMode:'solid',color:'#000000',crop:{x:1,y:0,width:1,height:4}}))[0].path);
  assert.deepEqual(rgba(scaled,0,0),[0,0,0,255]);assert.deepEqual(rgba(scaled,1,0),[0,0,0,255]);assert.deepEqual(rgba(scaled,2,0),[255,255,255,255]);
  await assert.rejects(processImages(canvas,[source],{tool:'redact',crop:{x:1,y:1,width:2,height:2},rotation:90}));
});
test('borders retain image proportions and round/circle outputs contain true transparent corners',async()=>{
  const {canvas}=nativePlatform(),source=fixture('framed',8,4,()=>[200,20,30,255]);
  const border=await pixels((await processImages(canvas,[source],{tool:'border',format:'png',borderPadding:25,borderRatio:'square',background:'#ffffff'}))[0].path);
  assert.deepEqual([border.width,border.height],[10,10]);assert.deepEqual(rgba(border,0,0),[255,255,255,255]);assert.deepEqual(rgba(border,1,3),[200,20,30,255]);
  const circle=await pixels((await processImages(canvas,[source],{tool:'round',format:'png',roundShape:'circle'}))[0].path);
  assert.deepEqual([circle.width,circle.height],[4,4]);assert.ok(rgba(circle,0,0)[3]<255);assert.deepEqual(rgba(circle,2,2),[200,20,30,255]);
  const rounded=await pixels((await processImages(canvas,[fixture('rounded',20,20,()=>[0,0,255,255])],{tool:'round',format:'png',roundRadius:50}))[0].path);
  assert.equal(rgba(rounded,0,0)[3],0);assert.deepEqual(rgba(rounded,10,10),[0,0,255,255]);
});
test('photo presets crop to their aspect instead of stretching the entire source',async()=>{
  const {canvas}=nativePlatform(),source=fixture('photo-spec',12,4,x=>x<4?[255,0,0,255]:x<8?[0,255,0,255]:[0,0,255,255]);
  const result=await pixels((await processImages(canvas,[source],{tool:'photo',format:'png',specWidth:4,specHeight:4}))[0].path);
  assert.deepEqual([result.width,result.height],[4,4]);assert.deepEqual(rgba(result,0,0),[0,255,0,255]);assert.deepEqual(rgba(result,3,3),[0,255,0,255]);
});
test('the color picker reads the original pixel rather than a scaled preview',async()=>{
  const {canvas,exports}=nativePlatform(),source=fixture('pixel-inspector',100,2,x=>x===99?[255,0,0,255]:[0,0,0,255]);
  assert.deepEqual(await readImagePixel(canvas,source,99,1),{x:99,y:1,rgba:[255,0,0,255]});
  assert.deepEqual((await readImagePixel(canvas,source,1000,0)).rgba,[255,0,0,255]);
  await assert.rejects(readImagePixel(canvas,source,NaN,0));assert.equal(exports.length,0);
});
test('portrait decoding bounds large images, preserves aspect/alpha and exports actual transparent PNG', async () => {
  const { canvas } = nativePlatform();
  const large = fixture('portrait-large', 2560, 1440, () => [0, 0, 200, 128]);
  const raster = await readPortraitRaster(canvas, large);
  assert.deepEqual([raster.width, raster.height], [1280, 720]);
  assert.equal(raster.data.length, 1280 * 720 * 4); assert.equal(raster.data[3], 128);
  const narrow = await readPortraitRaster(canvas, fixture('portrait-narrow', 1, 2560, () => [200, 0, 0, 255]));
  assert.deepEqual([narrow.width, narrow.height], [1, 1280]);
  await assert.rejects(readPortraitRaster(canvas, large, { aborted: true }), { code: 'CANCELLED' });
  const small = fixture('portrait-transparent', 8, 4, (x) => [0, 0, 200, x < 4 ? 0 : 128]);
  const decoded = await readPortraitRaster(canvas, small);
  const exported = await renderCanvasImage(canvas, decoded, (ctx) => {
    const data = ctx.createImageData(decoded.width, decoded.height); data.data.set(decoded.data); ctx.putImageData(data, 0, 0);
  });
  const output = await pixels(exported.path);
  assert.equal(output.data[3], 0); assert.equal(output.data[7 * 4 + 3], 128);
});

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

function assertPixelBlocks(image, pixelSize) {
  const columns = Math.ceil(image.width / pixelSize);
  const rows = Math.ceil(image.height / pixelSize);
  const palette = new Set();
  let covered = 0;
  for (let row = 0; row < rows; row += 1) {
    const top = Math.floor(row * image.height / rows);
    const bottom = Math.floor((row + 1) * image.height / rows);
    for (let column = 0; column < columns; column += 1) {
      const left = Math.floor(column * image.width / columns);
      const right = Math.floor((column + 1) * image.width / columns);
      const color = rgba(image, left, top);
      palette.add(color.join(','));
      for (let y = top; y < bottom; y += 1) {
        for (let x = left; x < right; x += 1) {
          assert.deepEqual(rgba(image, x, y), color, `mixed color in block ${column},${row} at ${x},${y}`);
          covered += 1;
        }
      }
    }
  }
  assert.equal(covered, image.width * image.height);
  return palette.size;
}

test('native PNG pixelation paints hard single-color blocks and covers non-divisible edges', { timeout: 60000 }, async () => {
  const source = fixture('pixelate-gradient', 137, 91, (x, y) => [Math.floor(x * 255 / 136), Math.floor(y * 255 / 90), (x + y) % 256, 255]);
  const { canvas } = nativePlatform();
  const paletteSizes = [];
  for (const pixelSize of [8, 24, 64, 256]) {
    const [result] = await processImages(canvas, [source], { tool: 'pixelate', format: 'png', pixelSize });
    const actual = await pixels(result.path);
    assert.equal(actual.width, source.width);
    assert.equal(actual.height, source.height);
    paletteSizes.push(assertPixelBlocks(actual, pixelSize));
    for (let index = 3; index < actual.data.length; index += 4) assert.equal(actual.data[index], 255);
    assert.notDeepEqual(rgba(actual, 0, 0), [0, 0, 0, 255]);
  }
  for (let index = 1; index < paletteSizes.length; index += 1) assert.ok(paletteSizes[index] < paletteSizes[index - 1]);
  assert.equal(paletteSizes[3], 1);
});

test('native pixelation retains transparent and partial alpha for PNG and composites JPEG', { timeout: 60000 }, async () => {
  const source = fixture('pixelate-alpha', 96, 48, (x) => x < 32 ? [0, 0, 0, 0] : x < 64 ? [240, 30, 40, 128] : [30, 180, 60, 255]);
  const { canvas } = nativePlatform();
  const options = { tool: 'pixelate', pixelSize: 16, background: '#20b060', quality: 100 };
  const [png] = await processImages(canvas, [source], { ...options, format: 'png' });
  const [jpg] = await processImages(canvas, [source], { ...options, format: 'jpg' });
  const pngPixels = await pixels(png.path);
  const jpgPixels = await pixels(jpg.path);
  assertPixelBlocks(pngPixels, 16);
  assert.deepEqual(rgba(pngPixels, 4, 24), [0, 0, 0, 0]);
  assert.ok(Math.abs(rgba(pngPixels, 48, 24)[3] - 128) <= 1);
  assert.equal(rgba(pngPixels, 88, 24)[3], 255);
  const background = rgba(jpgPixels, 4, 24);
  [32, 176, 96, 255].forEach((value, index) => assert.ok(Math.abs(background[index] - value) <= 3));
  const composite = rgba(jpgPixels, 48, 24);
  [136, 103, 68, 255].forEach((value, index) => assert.ok(Math.abs(composite[index] - value) <= 4));
});

test('native pixelation keeps batch images distinct and applies rotation and flips', { timeout: 60000 }, async () => {
  const source = fixture('pixelate-turns', 48, 32, (x, y) => [40 + Math.floor(x / 16) * 80, 40 + Math.floor(y / 16) * 160, 90, 255]);
  const second = fixture('pixelate-second', 37, 19, () => [20, 170, 220, 255]);
  const { canvas } = nativePlatform();
  const [base] = await processImages(canvas, [source], { tool: 'pixelate', format: 'png', pixelSize: 16 });
  const original = await pixels(base.path);
  for (const rotation of [0, 90, 180, 270]) {
    const [firstResult, secondResult] = await processImages(canvas, [source, second], { tool: 'pixelate', format: 'png', pixelSize: 16, rotation, flipX: true });
    const actual = await pixels(firstResult.path);
    const other = await pixels(secondResult.path);
    assert.equal(actual.width, rotation % 180 ? 32 : 48);
    assert.equal(actual.height, rotation % 180 ? 48 : 32);
    assert.equal(other.width, rotation % 180 ? 19 : 37);
    assert.equal(other.height, rotation % 180 ? 37 : 19);
    assert.equal(firstResult.sourceId, source.id);
    assert.equal(secondResult.sourceId, second.id);
    assertPixelBlocks(actual, 16);
    assertPixelBlocks(other, 16);
    assert.deepEqual(rgba(other, other.width - 1, other.height - 1), [20, 170, 220, 255]);
    for (let y = 0; y < source.height; y += 1) {
      for (let x = 0; x < source.width; x += 1) {
        const fx = source.width - 1 - x;
        const position = rotation === 90 ? [source.height - 1 - y, fx]
          : rotation === 180 ? [source.width - 1 - fx, source.height - 1 - y]
            : rotation === 270 ? [y, source.width - 1 - fx] : [fx, y];
        assert.deepEqual(rgba(actual, ...position), rgba(original, x, y));
      }
    }
  }
});

test('native pixelated preview matches exported block colors and grid after scaling', { timeout: 60000 }, async () => {
  const source = fixture('pixelate-preview', 973, 617, (x, y) => [Math.floor(x * 255 / 972), Math.floor(y * 255 / 616), 140, 255]);
  const { canvas, exports } = nativePlatform();
  const options = { tool: 'pixelate', format: 'png', pixelSize: 24, rotation: 90, flipY: true };
  const [result] = await processImages(canvas, [source], options);
  const output = await pixels(result.path);
  const dimensions = await renderPixelatedPreview(canvas, source, options);
  const preview = { ...dimensions, data: canvas.getContext('2d').getImageData(0, 0, dimensions.width, dimensions.height).data };
  assert.equal(dimensions.height, 720);
  assert.equal(dimensions.width, Math.floor(617 * 720 / 973));
  assert.equal(exports.length, 1);
  const columns = Math.ceil(output.width / options.pixelSize);
  const rows = Math.ceil(output.height / options.pixelSize);
  for (let row = 0; row < rows; row += 1) {
    for (let column = 0; column < columns; column += 1) {
      const expected = rgba(output, Math.floor(column * output.width / columns), Math.floor(row * output.height / rows));
      const left = Math.floor(column * preview.width / columns);
      const right = Math.floor((column + 1) * preview.width / columns);
      const top = Math.floor(row * preview.height / rows);
      const bottom = Math.floor((row + 1) * preview.height / rows);
      assert.deepEqual(rgba(preview, left, top), expected);
      assert.deepEqual(rgba(preview, right - 1, bottom - 1), expected);
    }
  }
});

test('native pixel sampling stays identical across canvases with different readback histories', { timeout: 60000 }, async () => {
  const source = fixture('pixelate-repeated-preview', 1200, 800, (x, y) => [(x * 37 + y * 19) % 256, (x * 7 + y * 31) % 256, (x * 23 + y * 11) % 256, 255]);
  const { canvas } = nativePlatform();
  const previewCanvas = createCanvas(1, 1);
  previewCanvas.createImage = () => new Image();
  for (const pixelSize of [24, 16, 16, 64]) {
    const options = { tool: 'pixelate', format: 'png', pixelSize };
    const dimensions = await renderPixelatedPreview(previewCanvas, source, options);
    if (pixelSize === 24) continue;
    const [result] = await processImages(canvas, [source], options);
    const output = await pixels(result.path);
    const preview = { ...dimensions, data: previewCanvas.getContext('2d').getImageData(0, 0, dimensions.width, dimensions.height).data };
    const columns = Math.ceil(output.width / pixelSize);
    const rows = Math.ceil(output.height / pixelSize);
    for (let row = 0; row < rows; row += 1) {
      for (let column = 0; column < columns; column += 1) {
        assert.deepEqual(rgba(preview, Math.floor((column + 0.5) * preview.width / columns), Math.floor((row + 0.5) * preview.height / rows)),
          rgba(output, Math.floor((column + 0.5) * output.width / columns), Math.floor((row + 0.5) * output.height / rows)));
      }
    }
  }
});

test('native workflow crops cover variants from the original and contains without stretching', { timeout: 60000 }, async () => {
  const source = fixture('workflow-cover-contain', 120, 80, (x, y) => [x * 2, y * 3, 90, 255]);
  const original = await pixels(source.path);
  const { canvas } = nativePlatform();
  const results = await processWorkflow(canvas, [source], [
    { id: 'cover', resizeMode: 'exact', width: 80, height: 80, format: 'png', fit: 'cover' },
    { id: 'contain', resizeMode: 'exact', width: 120, height: 120, format: 'png', fit: 'contain', background: '#16b090' },
    { id: 'original', resizeMode: 'original', format: 'png' },
  ]);
  const cover = await pixels(results[0].path);
  const contain = await pixels(results[1].path);
  const untouched = await pixels(results[2].path);
  assert.equal(cover.width, 80);
  assert.equal(cover.height, 80);
  assert.equal(contain.width, 120);
  assert.equal(contain.height, 120);
  assert.deepEqual(rgba(contain, 60, 0), [22, 176, 144, 255]);
  assert.deepEqual(rgba(contain, 60, 119), [22, 176, 144, 255]);
  for (let y = 0; y < 80; y += 1) {
    for (let x = 0; x < 120; x += 1) {
      assert.deepEqual(rgba(contain, x, y + 20), rgba(original, x, y));
      if (x < 80) assert.deepEqual(rgba(cover, x, y), rgba(original, x + 20, y));
    }
  }
  assertPixelsEqual(untouched.data, original.data);
  assert.equal(results[2].size, fs.statSync(results[2].path).size);
});

test('native workflow handles portrait fitting, avoids long-edge enlargement, and keeps PNG alpha', { timeout: 60000 }, async () => {
  const source = fixture('workflow-portrait-alpha', 40, 80, (x, y) => x < 10 ? [0, 0, 0, 0] : [70, y * 3, 220, 255]);
  const { canvas } = nativePlatform();
  const results = await processWorkflow(canvas, [source], [
    { id: 'large-edge', resizeMode: 'longEdge', edge: 1600, format: 'png' },
    { id: 'small-edge', resizeMode: 'longEdge', edge: 40, format: 'png' },
    { id: 'contain', resizeMode: 'exact', width: 80, height: 80, fit: 'contain', format: 'png', background: '#ffffff' },
    { id: 'cover', resizeMode: 'exact', width: 40, height: 40, fit: 'cover', format: 'png' },
  ]);
  assert.deepEqual(results.map((result) => [result.width, result.height]), [[40, 80], [20, 40], [80, 80], [40, 40]]);
  const natural = await pixels(results[0].path);
  const reduced = await pixels(results[1].path);
  const contain = await pixels(results[2].path);
  const cover = await pixels(results[3].path);
  assert.deepEqual(rgba(natural, 0, 40), [0, 0, 0, 0]);
  assert.deepEqual(rgba(reduced, 0, 20), [0, 0, 0, 0]);
  assert.deepEqual(rgba(contain, 0, 40), [255, 255, 255, 255]);
  assert.deepEqual(rgba(contain, 20, 40), [255, 255, 255, 255]);
  assert.deepEqual(rgba(contain, 40, 40), [70, 120, 220, 255]);
  assert.deepEqual(rgba(cover, 20, 0), [70, 60, 220, 255]);
  assert.deepEqual(rgba(cover, 20, 39), [70, 177, 220, 255]);
});

test('native workflow stamps the resized canvas and does not contaminate subsequent variants', { timeout: 60000 }, async () => {
  const source = fixture('workflow-watermark', 800, 520, () => [15, 45, 70, 255]);
  const { canvas } = nativePlatform();
  const results = await processWorkflow(canvas, [source], [
    { id: 'marked', resizeMode: 'exact', width: 400, height: 260, format: 'png', watermarkEnabled: true, watermarkText: 'LightPic', fontSize: 42, opacity: 80, angle: 0, watermarkPosition: 'center' },
    { id: 'plain', resizeMode: 'exact', width: 400, height: 260, format: 'png', watermarkEnabled: false },
  ]);
  const marked = await pixels(results[0].path);
  const plain = await pixels(results[1].path);
  assert.equal(marked.width, 400);
  assert.equal(marked.height, 260);
  let changed = 0;
  for (let y = 0; y < 260; y += 1) {
    for (let x = 0; x < 400; x += 1) {
      assert.deepEqual(rgba(plain, x, y), [15, 45, 70, 255]);
      if (rgba(marked, x, y)[0] !== 15) {
        changed += 1;
        assert.ok(y >= 100 && y <= 160, 'stamp must use resized output coordinates');
      }
    }
  }
  assert.ok(changed > 100);
});

test('native workflow JPEG byte budgets keep each fixed resolution and report unreachable targets', { timeout: 60000 }, async () => {
  let random = 42;
  const source = fixture('workflow-byte-budget', 600, 400, () => {
    const channels = [];
    for (let index = 0; index < 3; index += 1) {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      channels.push(random >>> 24);
    }
    return channels.concat(255);
  });
  const { canvas } = nativePlatform();
  const results = await processWorkflow(canvas, [source], [
    { id: 'reachable', resizeMode: 'exact', width: 600, height: 400, quality: 92, targetKB: 30 },
    { id: 'impossible', resizeMode: 'exact', width: 600, height: 400, quality: 92, targetKB: 0.1 },
  ]);
  assert.equal(results[0].targetMet, true);
  assert.ok(results[0].size <= 30 * 1024);
  assert.equal(results[0].warning, undefined);
  assert.equal(results[1].targetMet, false);
  assert.ok(results[1].size > 0.1 * 1024);
  assert.match(results[1].warning, /保留指定尺寸时未能达到/);
  for (const result of results) {
    const decoded = await pixels(result.path);
    assert.equal(result.size, fs.statSync(result.path).size);
    assert.equal(result.width, 600);
    assert.equal(result.height, 400);
    assert.equal(decoded.width, 600);
    assert.equal(decoded.height, 400);
    assert.equal(result.format, 'jpg');
  }
});
