const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const codec = require('../miniprogram/utils/motion-codec');

function setup() {
  const files = new Map(), state = { removed: 0, destroyed: 0, captured: [], nullReads: 0 };
  let serial = 0, gl;
  const sourceFrames = Array.from({ length: 10 }, (_, index) => ({ width: 4, height: 2,
    data: new Uint8Array(Array.from({ length: 8 }, () => index < 5 ? [255,0,0,255] : [0,255,0,255]).flat()).buffer }));
  files.set('wxfile://source.mp4', { bytes: Buffer.from('native-source-placeholder'), width: 4, height: 2, duration: 1, frames: sourceFrames });
  const storage = {
    getFileInfo(args) {
      const file = files.get(args.filePath);
      if (!file) { args.fail({}); return; }
      args.success({ size: file.bytes.length, digest: crypto.createHash('md5').update(file.bytes).digest('hex') });
    },
    readFileSync(path) { const bytes = files.get(path).bytes; return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length); },
    writeFileSync(path, data) { files.set(path, { bytes: Buffer.from(data) }); },
    unlink(args) { files.delete(args.filePath); if (args.success) args.success({}); },
  };
  const wx = {
    env: { USER_DATA_PATH: 'wxfile://usr' }, getFileSystemManager: () => storage,
    getVideoInfo(args) { const file = files.get(args.src); args.success({ width: file.width, height: file.height, duration: file.duration, orientation: 'up' }); },
    canvasToTempFilePath(args) {
      const path = `wxfile://frame-${++serial}.png`;
      files.set(path, { bytes: args.canvas.toBuffer('image/png') }); args.success({ tempFilePath: path });
    },
    createVideoDecoder() {
      const callbacks = {}; let data, index = 0;
      return {
        on(name, callback) { callbacks[name] = callback; },
        async start(options) { data = files.get(options.source); },
        async seek(milliseconds) { index = Math.floor(milliseconds / 100); },
        getFrameData() {
          if (state.nullReads > 0) { state.nullReads--; return null; }
          if (index < data.frames.length) {
            const frame = data.frames[index++];
            return state.shortOutput && data !== files.get('wxfile://source.mp4') ? { ...frame, data: frame.data.slice(0,4) } : frame;
          }
          callbacks.ended(); return null;
        },
        async remove() { state.removed++; },
      };
    },
    createOffscreenCanvas() {
      gl = {
        createShader: () => ({}), shaderSource() {}, compileShader() {}, getShaderParameter: () => true,
        createProgram: () => ({}), attachShader() {}, linkProgram() {}, getProgramParameter: () => true, useProgram() {},
        createBuffer: () => ({}), bindBuffer() {}, bufferData() {}, getAttribLocation: () => 0, enableVertexAttribArray() {}, vertexAttribPointer() {},
        createTexture: () => ({}), activeTexture() {}, bindTexture() {}, uniform1i() {}, getUniformLocation: () => ({}), texParameteri() {}, viewport() {},
        texImage2D(...args) { state.pixels = new Uint8Array(args[args.length - 1]); }, drawArrays() {}, flush() {}, isContextLost: () => false,
        deleteTexture() {}, deleteBuffer() {}, deleteShader() {}, deleteProgram() {},
      };
      return { getContext: () => gl };
    },
    createMediaRecorder(_, options) {
      return {
        async start() { state.captured = []; },
        async requestFrame(callback) { callback(); state.captured.push(state.pixels.slice()); },
        async stop() {
          const path = 'wxfile://recorded.mp4';
          files.set(path, { bytes: Buffer.from('native-recording-placeholder'), width: options.width, height: options.height,
            duration: state.captured.length / options.fps * (state.speed || 1), frames: state.captured.map((data) => ({ width: options.width, height: options.height, data: data.buffer })) });
          return { tempFilePath: path };
        },
        async destroy() { state.destroyed++; },
      };
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/utils/motion-engine'), 'utf8'), {
    module, wx, require: () => codec, setTimeout, clearTimeout, setInterval, clearInterval,
  });
  return { engine: module.exports, wx, state, files, canvas: createCanvas(1,1) };
}

test('video-to-GIF writes a real animated GIF and emits every decoded output frame for moderation', async () => {
  const f = setup();
  const source = await f.engine.inspect('wxfile://source.mp4', 'video');
  const output = await f.engine.convert(source, { duration: 1 }, { canvas: f.canvas });
  const gif = codec.readGif(f.files.get(output.path).bytes);
  assert.equal(gif.frames.length, 10); assert.equal(gif.duration, 1);
  assert.equal(output.frames.length, 10); assert.equal(f.state.removed, 1);
  const iterator = codec.gifFrames(gif);
  assert.deepEqual(Array.from(iterator.at(0).data.slice(0,4)), [255,0,0,255]);
  assert.deepEqual(Array.from(iterator.at(500).data.slice(0,4)), [0,255,0,255]);
  for (const frame of output.frames) {
    const image = await loadImage(f.files.get(frame.path).bytes);
    assert.equal(image.width, 4); assert.equal(image.height, 2);
  }
  f.engine.cleanup(output.files);
  assert.equal(f.files.size, 1, 'temporary outputs must be removed while the input remains');
});

test('GIF-to-video submits sampled pixels to the native recorder and audits every decoded MP4 frame', async () => {
  const f = setup(), options = codec.settings({ duration: 1 }, { duration: 1 });
  const writer = codec.gifWriter({ width: 4, height: 2 }, options);
  for (const frame of f.files.get('wxfile://source.mp4').frames) writer.write(new Uint8Array(frame.data));
  f.files.set('wxfile://input.gif', { bytes: Buffer.from(writer.finish()) });
  const source = await f.engine.inspect('wxfile://input.gif', 'gif');
  f.state.nullReads = 3;
  const output = await f.engine.convert(source, { duration: 1 }, { canvas: f.canvas });
  assert.equal(output.format, 'mp4'); assert.equal(output.duration, 1); assert.equal(output.frames.length, 10);
  assert.equal(f.state.captured.length, 10); assert.equal(f.state.destroyed, 1); assert.equal(f.state.removed, 1);
  assert.deepEqual(Array.from(f.state.captured[0].slice(0,4)), [255,0,0,255]);
  assert.deepEqual(Array.from(f.state.captured[5].slice(0,4)), [0,255,0,255]);
  assert.equal(output.frameCount, output.frames.length);
  f.state.speed = .5;
  await assert.rejects(f.engine.convert(source, { duration: 1 }, { canvas: f.canvas }), /时长或尺寸异常/);
  f.state.speed = 1;
  f.state.shortOutput = true;
  await assert.rejects(f.engine.convert(source, { duration: 1 }, { canvas: f.canvas }), /画面数据不完整/);
  assert.equal(f.files.has('wxfile://recorded.mp4'),false,'an incomplete native frame must block and remove its MP4');
});

test('motion cancellation releases the native decoder and cleans generated candidates', async () => {
  const f = setup(), signal = { aborted: false };
  const source = await f.engine.inspect('wxfile://source.mp4', 'video');
  await assert.rejects(f.engine.convert(source, { duration: 1 }, { canvas: f.canvas, signal,
    onProgress(value) { if (value.label === '准备检测画面') signal.aborted = true; },
  }), { code: 'CANCELLED' });
  assert.equal(f.state.removed, 1); assert.equal(f.files.size, 1);
});

test('motion inspection rejects remote media and invalid metadata before conversion', async () => {
  const f = setup();
  await assert.rejects(f.engine.inspect('https://example.com/private.mp4','video'));
  f.files.get('wxfile://source.mp4').duration = 61;
  await assert.rejects(f.engine.inspect('wxfile://source.mp4','video'));
  f.files.get('wxfile://source.mp4').duration = 1;
  f.files.get('wxfile://source.mp4').width = 10000;
  await assert.rejects(f.engine.inspect('wxfile://source.mp4','video'));
});

test('local GIF optimization changes timing while preserving transparent pixels and frame disposal',async()=>{
  const f=setup(),options={duration:.4,fps:5,frameCount:2,loop:true,preserveAlpha:true};
  const writer=codec.gifWriter({width:4,height:2},options);
  writer.write(new Uint8Array(Array.from({length:8},(_,i)=>i<4?[255,0,0,255]:[0,0,0,0]).flat()));
  writer.write(new Uint8Array(Array.from({length:8},(_,i)=>i>=4?[0,0,255,255]:[0,0,0,0]).flat()));
  f.files.set('wxfile://alpha.gif',{bytes:Buffer.from(writer.finish())});
  const source=await f.engine.inspect('wxfile://alpha.gif','gif');
  const result=await f.engine.convert(source,{operation:'optimize',duration:.4,fps:10,speed:2},{canvas:f.canvas});
  const gif=codec.readGif(f.files.get(result.path).bytes),iterator=codec.gifFrames(gif);
  assert.equal(gif.duration,.2);assert.equal(result.frameCount,2);
  assert.deepEqual(Array.from(iterator.next().data.slice(0,4)),[255,0,0,255]);
  const second=iterator.next();assert.equal(second.data[3],0);assert.deepEqual(Array.from(second.data.slice(16,20)),[0,0,255,255]);
  assert.equal(f.state.removed,0,'pure GIF optimization never invokes native video decoders');
});
test('GIF extraction emits original ordered PNG frames and snapshots emit exactly one video frame',async()=>{
  const f=setup(),writer=codec.gifWriter({width:4,height:2},codec.settings({duration:1},{duration:1}));
  for(const frame of f.files.get('wxfile://source.mp4').frames)writer.write(new Uint8Array(frame.data));
  f.files.set('wxfile://split.gif',{bytes:Buffer.from(writer.finish())});
  const source=await f.engine.inspect('wxfile://split.gif','gif');
  const result=await f.engine.convert(source,{operation:'frames',start:.4,duration:.3},{canvas:f.canvas});
  assert.equal(result.format,'frames');assert.equal(result.frameCount,3);
  const first=await loadImage(f.files.get(result.frames[0].path).bytes),ctx=createCanvas(4,2).getContext('2d');ctx.drawImage(first,0,0);
  assert.deepEqual(Array.from(ctx.getImageData(0,0,1,1).data),[255,0,0,255]);
  const video=await f.engine.inspect('wxfile://source.mp4','video');
  const snapshot=await f.engine.convert(video,{operation:'snapshot',start:.7},{canvas:f.canvas});
  assert.equal(snapshot.frameCount,1);assert.equal(snapshot.format,'frames');assert.equal(f.state.removed,1);
  const image=await loadImage(f.files.get(snapshot.frames[0].path).bytes);ctx.drawImage(image,0,0);assert.deepEqual(Array.from(ctx.getImageData(0,0,1,1).data),[0,255,0,255]);
});
test('GIF extraction above the output frame limit rejects and removes every temporary PNG',async()=>{
  const f=setup(),writer=codec.gifWriter({width:4,height:2},{duration:3.2,fps:50,frameCount:160,loop:true});
  const pixels=new Uint8Array(Array.from({length:8},()=>[255,0,0,255]).flat());
  for(let i=0;i<160;i++)writer.write(pixels);
  f.files.set('wxfile://many.gif',{bytes:Buffer.from(writer.finish())});
  const source=await f.engine.inspect('wxfile://many.gif','gif');
  await assert.rejects(f.engine.convert(source,{operation:'frames',duration:3.2},{canvas:f.canvas}),/150/);
  assert.equal(f.files.size,2,'only original input files remain');
});
