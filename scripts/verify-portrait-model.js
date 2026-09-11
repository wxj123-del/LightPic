const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const os = require('node:os');
const { performance } = require('node:perf_hooks');
const ort = require('onnxruntime-node');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { MODEL, prepareInput, readAlpha, resizeMask, composite } = require('../miniprogram/utils/portrait-mask');

async function main() {
  const root = path.resolve(__dirname, '..'); const directory = path.join(root, 'artifacts/portrait-model');
  fs.mkdirSync(directory, { recursive: true });
  const asset = JSON.parse(fs.readFileSync(path.join(root, 'miniprogram', MODEL.path), 'utf8'));
  const model = Buffer.from(asset.base64, 'base64'); const sha256 = crypto.createHash('sha256').update(model).digest('hex');
  assert.equal(sha256, MODEL.sha256); assert.equal(model.length, 462352);
  assert.equal(asset.sha256, sha256); assert.match(asset.license, /Apache License/); assert.match(asset.notice, /MediaPipe/);
  const image = await loadImage(path.join(root, 'miniprogram/images/portrait-demo.jpg'));
  const canvas = createCanvas(image.width, image.height); const context = canvas.getContext('2d'); context.drawImage(image, 0, 0);
  const raster = { width: image.width, height: image.height, data: context.getImageData(0, 0, image.width, image.height).data };
  const input = prepareInput(raster); const started = performance.now();
  const session = await ort.InferenceSession.create(model, { executionProviders: ['cpu'] });
  const loadMs = performance.now() - started;
  try {
    assert.deepEqual(session.inputNames, [MODEL.input]); assert.deepEqual(session.outputNames, [MODEL.output]);
    const inferenceMs = []; let alpha;
    for (let i = 0; i < 3; i++) {
      const time = performance.now(); const output = await session.run({ [MODEL.input]: new ort.Tensor('float32', input, [1, 3, 256, 256]) });
      inferenceMs.push(performance.now() - time); alpha = readAlpha(output[MODEL.output]).slice();
    }
    const foreground = [[120, 70], [110, 40], [130, 190]].map(([x, y]) => alpha[y * 256 + x]);
    const background = [[10, 10], [245, 10]].map(([x, y]) => alpha[y * 256 + x]);
    assert.ok(foreground.every((value) => value > 0.9)); assert.ok(background.every((value) => value < 0.1));
    fs.writeFileSync(path.join(directory, 'demo-alpha.bin'), Buffer.from(alpha.buffer));
    const mask = resizeMask(alpha, raster);
    for (const [name, color] of [['transparent', ''], ['blue', '#438edb']]) {
      const result = context.createImageData(image.width, image.height); result.data.set(composite(raster, mask, color));
      context.putImageData(result, 0, 0); fs.writeFileSync(path.join(directory, `${name}.png`), await canvas.encode('png'));
    }
    const report = { testedAt: new Date().toISOString(), runtime: `onnxruntime-node ${require('onnxruntime-node/package.json').version}`,
      platform: `${os.platform()} ${os.arch()}`, cpu: os.cpus()[0].model, modelBytes: model.length, sha256,
      loadMs, inferenceMs, foreground, background,
      limits: 'Desktop CPU inference only. Does not validate WeChat operators, iOS/Android speed, memory or cutout quality on other portraits.' };
    fs.writeFileSync(path.join(directory, 'report.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report, null, 2));
  } finally { await session.release(); }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
