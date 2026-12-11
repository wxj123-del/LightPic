const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const codec = require('../miniprogram/utils/motion-codec');
const automator = require('./helpers/ui-automator');
const directory = path.resolve(__dirname, '../artifacts/motion');
const ffmpeg = process.env.FFMPEG_BINARY || 'ffmpeg';
let app;
const exceptions = [];

async function until(check, label) {
  const end = Date.now() + 30000;
  while (Date.now() < end) { if (await check()) return; await new Promise((resolve) => setTimeout(resolve, 100)); }
  throw new Error(`${label}: timed out`);
}
function runFfmpeg(args) { execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-y', ...args]); }
function rawFrames(file) {
  const raw = execFileSync(ffmpeg, ['-hide_banner','-loglevel','error','-i',file,'-f','rawvideo','-pix_fmt','rgba','-'], { maxBuffer: 5000000 });
  const size = 160 * 96 * 4, frames = [];
  for (let offset = 0; offset < raw.length; offset += size) frames.push(raw.subarray(offset,offset + size).toString('base64'));
  assert.equal(frames.length,5);
  return frames;
}
async function screenshot(name) { await (await app.currentPage()).waitFor(200); await app.screenshot({ path: path.join(directory,name + '.png') }); }
async function main() {
  fs.mkdirSync(directory,{ recursive: true });
  const photo = await loadImage(path.resolve(__dirname,'../miniprogram/images/sample.jpg'));
  const canvas = createCanvas(160,96), ctx = canvas.getContext('2d'), frames = [];
  for (let i = 0; i < 5; i++) {
    const width = photo.width * (1 - i * .04), height = width * .6;
    ctx.drawImage(photo,(photo.width-width)/2,(photo.height-height)/2,width,height,0,0,160,96);
    frames.push(Buffer.from(ctx.getImageData(0,0,160,96).data));
  }
  fs.writeFileSync(path.join(directory,'input.rgba'),Buffer.concat(frames));
  const input = path.join(directory,'input.mp4');
  runFfmpeg(['-f','rawvideo','-pix_fmt','rgba','-s','160x96','-r','5','-i',path.join(directory,'input.rgba'),'-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',input]);
  app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  app.on('exception',(error) => exceptions.push(error));
  const home = await app.reLaunch('/pages/index/index');
  await (await require('./helpers/home-tools').findTool(home, 'motion')).tap();
  await until(async () => (await app.currentPage()).path === 'pages/motion/index','motion entrance');
  let page = await app.currentPage();
  assert.match(await page.data('supportReason'),/手机微信/);
  await screenshot('01-device-limitation');

  // Simulator-only codec substitutions; the runtime reports unsupported native video APIs honestly.
  await app.evaluate((fixture) => {
    const content = require('utils/content-safety.js');
    const state = getApp().__motionSmoke = { content, initialize: content.initialize, original: {}, frames: fixture.frames.map((frame) => wx.base64ToArrayBuffer(frame)),
      outputFrames: [], captured: [], mp4: '', recordIndex: 0, shares: 0, saves: 0 };
    for (const name of ['getDeviceInfo','createVideoDecoder','createMediaRecorder','getSetting','saveVideoToPhotosAlbum','shareFileMessage']) state.original[name] = wx[name];
    content.initialize = () => true;
    wx.getDeviceInfo = () => ({ platform: 'ios' });
    wx.getSetting = (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
    wx.saveVideoToPhotosAlbum = (args) => { state.saves++; args.success({}); };
    wx.shareFileMessage = (args) => { state.shares++; args.fail({ errMsg: 'shareFileMessage:fail cancel' }); };
    const input = wx.env.USER_DATA_PATH + '/motion-smoke-input.mp4';
    wx.getFileSystemManager().writeFileSync(input,fixture.video,'base64');
    wx.createVideoDecoder = () => {
      let index = 0, frames; const callbacks = {};
      return {
        on: (name,callback) => { callbacks[name] = callback; },
        async start(options) { frames = options.source === input ? state.frames : state.outputFrames; },
        async seek(position) { index = Math.floor(position / 200); },
        getFrameData() {
          if (index >= frames.length) { callbacks.ended(); return null; }
          return { width: 160, height: 96, data: frames[index++].slice(0) };
        },
        async remove() {},
      };
    };
    wx.createMediaRecorder = (canvas,options) => ({
      async start() { state.captured = []; },
      async requestFrame(callback) {
        callback();
        const gl = canvas.getContext('webgl'), bytes = new Uint8Array(options.width * options.height * 4);
        gl.readPixels(0,0,options.width,options.height,gl.RGBA,gl.UNSIGNED_BYTE,bytes);
        state.captured.push(wx.arrayBufferToBase64(bytes.buffer));
      },
      async stop() {
        const file = wx.env.USER_DATA_PATH + '/motion-smoke-output-' + (++state.recordIndex) + '.mp4';
        wx.getFileSystemManager().writeFileSync(file,state.mp4,'base64');
        return { tempFilePath: file };
      },
      async destroy() {},
    });
  }, { frames: rawFrames(input), video: fs.readFileSync(input,'base64') });
  page = await app.reLaunch('/pages/motion/index');
  await until(async () => await page.data('ready'),'motion canvas');
  await page.callMethod('loadFile',await app.evaluate(() => wx.env.USER_DATA_PATH + '/motion-smoke-input.mp4'),'示例视频.mp4');
  await until(async () => !!(await page.data('source')),'video metadata');
  await page.callMethod('changeOption',{ currentTarget: { dataset: { key: 'fps', value: 5 } } });
  await screenshot('02-video-settings');
  await page.callMethod('generate');
  await until(async () => {
    const data = await page.data();
    if (data.error && !data.busy) throw new Error(data.error);
    return !data.busy && !!data.result;
  },'video-to-GIF');
  assert.equal(await page.data('error'),'');
  const gif = await page.data('result'); assert.equal(gif.format,'gif'); assert.equal(gif.frameCount,5);
  await screenshot('03-gif-result');
  const bytes = Buffer.from(await app.evaluate((file) => wx.getFileSystemManager().readFileSync(file,'base64'),gif.path),'base64');
  fs.writeFileSync(path.join(directory,'output.gif'),bytes);
  const decoded = codec.readGif(bytes); assert.equal(decoded.frames.length,5); assert.equal(decoded.duration,1);
  await page.callMethod('deliver',{ currentTarget: { dataset: { action: 'file' } } });
  await until(async () => !(await page.data('sharing')),'file export settled');
  assert.ok(await page.data('result'),'cancelled file export preserves the GIF');

  const mp4 = path.join(directory,'output.mp4');
  runFfmpeg(['-i',path.join(directory,'output.gif'),'-r','5','-c:v','libx264','-pix_fmt','yuv420p','-movflags','+faststart',mp4]);
  await app.evaluate((fixture) => {
    const state = getApp().__motionSmoke;
    state.mp4 = fixture.mp4; state.outputFrames = fixture.frames.map((frame) => wx.base64ToArrayBuffer(frame));
    wx.getFileSystemManager().writeFileSync(wx.env.USER_DATA_PATH + '/motion-smoke-input.gif',fixture.gif,'base64');
  }, { mp4: fs.readFileSync(mp4,'base64'), frames: rawFrames(mp4), gif: bytes.toString('base64') });
  await page.callMethod('switchMode',{ currentTarget: { dataset: { mode: 'gif' } } });
  await page.callMethod('loadFile',await app.evaluate(() => wx.env.USER_DATA_PATH + '/motion-smoke-input.gif'),'示例动图.gif');
  await until(async () => !!(await page.data('source')),'GIF metadata');
  await page.callMethod('changeOption',{ currentTarget: { dataset: { key: 'fps', value: 5 } } });
  await screenshot('04-gif-settings');
  await page.callMethod('generate');
  await until(async () => {
    const data = await page.data();
    if (data.error && !data.busy) throw new Error(data.error);
    return !data.busy && !!data.result;
  },'GIF-to-MP4');
  assert.equal(await page.data('error'),'');
  const video = await page.data('result'); assert.equal(video.format,'mp4'); assert.equal(video.frameCount,5);
  const captured = await app.evaluate(() => getApp().__motionSmoke.captured);
  const iterator = codec.gifFrames(decoded);
  for (const encoded of captured) {
    const actual = Buffer.from(encoded,'base64'), expected = iterator.next().data;
    for (let y = 0; y < 96; y++) {
      assert.deepEqual(actual.subarray(y*640,(y+1)*640),Buffer.from(expected.slice((95-y)*640,(96-y)*640)), 'WebGL must render the exact frame, including orientation');
    }
  }
  await screenshot('05-mp4-result');
  await page.callMethod('deliver',{ currentTarget: { dataset: { action: 'save' } } });
  await until(async () => !(await page.data('saving')),'video save settled');
  assert.equal(await page.data('error'),'');
  await page.callMethod('changeOption',{ currentTarget: { dataset: { key: 'edge', value: 240 } } });
  await app.evaluate(() => { getApp().__moderationSmoke.mode = 'unavailable'; });
  await page.callMethod('generate');
  await until(async () => !(await page.data('busy')) && !!(await page.data('error')),'moderation failure');
  assert.ok(!(await page.data('result'))); assert.match(await page.data('error'),/检测服务/);
  await screenshot('06-blocked');
  const nativeCalls = await app.evaluate(() => ({ shares: getApp().__motionSmoke.shares, saves: getApp().__motionSmoke.saves }));
  assert.deepEqual(nativeCalls,{ shares: 1, saves: 1 });
  assert.equal(exceptions.length,0,JSON.stringify(exceptions));
  fs.writeFileSync(path.join(directory,'report.json'),JSON.stringify({ system: await app.systemInfo(), exceptions, nativeCalls,
    gif: { frames: 5, duration: 1, bytes: bytes.length }, webglPixelComparison: true,
    limitation: 'VideoDecoder and MediaRecorder are simulator-only substitutes using FFmpeg fixtures. GIF encoding, PNG audit frames, WebGL rendering and file hashes are real. Moderation, album and file-share callbacks are simulated; no files are sent. Real device video codecs remain unverified.' },null,2));
  console.log('Motion UI, actual GIF encoding, exact WebGL pixels, save/export and moderation block verified. Native video codecs require device testing.');
}

main().catch((error) => { console.error(error.stack || error); process.exitCode = 1; })
  .finally(async () => {
    if (!app) return;
    try {
      await app.reLaunch('/pages/index/index');
      await app.evaluate(() => {
        const state = getApp().__motionSmoke;
        if (state) {
          state.content.initialize = state.initialize; Object.assign(wx,state.original); delete getApp().__motionSmoke;
          for (const name of ['motion-smoke-input.mp4','motion-smoke-input.gif']) { try { wx.getFileSystemManager().unlinkSync(wx.env.USER_DATA_PATH + '/' + name); } catch (_) {} }
        }
      });
    } finally { await app.disconnect(); }
  });
