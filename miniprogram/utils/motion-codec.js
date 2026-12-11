const { GifReader } = require('../vendor/omggif');
const { GIFEncoder, quantize, applyPalette } = require('../vendor/gifenc');

const LIMITS = { inputBytes: 50 * 1048576, gifBytes: 10 * 1048576, outputBytes: 15 * 1048576, frames: 150, duration: 10 };
const DEFAULTS = { start: 0, duration: 3, edge: 360, fps: 10, loop: true, background: '#ffffff',speed:1,operation:'convert' };
const failure = (message, code = 'INVALID_MEDIA') => Object.assign(new Error(message), { code });

function settings(source, values) {
  const options = Object.assign({}, DEFAULTS, values);
  for (const name of ['start', 'duration', 'edge', 'fps','speed']) options[name] = Number(options[name]);
  if(!['convert','optimize','snapshot','frames'].includes(options.operation)||![.5,1,1.5,2].includes(options.speed))throw failure('处理方式或播放速度无效');
  if (!source || !Number.isFinite(source.duration) || source.duration < .2) throw failure('文件时长不足 0.2 秒');
  if (!Number.isFinite(options.start) || options.start < 0 || options.start >= source.duration) throw failure('请填写有效的开始时间');
  if (options.operation!=='snapshot'&&(!Number.isFinite(options.duration) || options.duration < .2 || options.duration > 10
    || options.start + options.duration > source.duration + .001)) throw failure('片段须在原文件范围内，时长为 0.2 至 10 秒');
  if (![240, 360, 480].includes(options.edge) || ![5, 10, 15].includes(options.fps)) throw failure('请选择有效的尺寸和帧率');
  if (!['#ffffff', '#000000'].includes(options.background)) throw failure('请选择有效的背景颜色');
  options.outputDuration=options.operation==='optimize'?options.duration/options.speed:options.duration;
  if(options.operation==='optimize'&&options.outputDuration>10)throw failure('减速后超过 10 秒，请缩短片段');
  options.frameCount = options.operation==='snapshot'?1:Math.floor(Number((options.outputDuration * options.fps).toFixed(6)));
  if (!['snapshot','frames'].includes(options.operation)&&(options.frameCount < 2 || options.frameCount > LIMITS.frames)) throw failure('至少需要两帧，请增加片段时长或帧率');
  options.loop = options.loop !== false;
  return options;
}

function outputSize(width, height, edge, orientation = 'up', even = false) {
  const rotated = /^(left|right)/.test(orientation);
  const w = rotated ? height : width, h = rotated ? width : height;
  const scale = Math.min(1, edge / Math.max(w, h));
  const round = (n) => even ? Math.max(2, Math.floor(n / 2) * 2) : Math.max(1, Math.round(n));
  return { width: round(w * scale), height: round(h * scale) };
}

// Sample in display orientation without allocating a second full-resolution canvas.
function resizeRGBA(frame, size, orientation = 'up', background = null) {
  const { width, height } = frame;
  const source = new Uint8Array(frame.data.buffer || frame.data, frame.data.byteOffset || 0, frame.data.byteLength);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width * height > 8388608 || source.length !== width * height * 4) throw failure('视频画面数据无效');
  const result = new Uint8Array(size.width * size.height * 4);
  const bg = background === '#000000' ? 0 : 255;
  for (let y = 0; y < size.height; y++) {
    for (let x = 0; x < size.width; x++) {
      let u = (x + .5) / size.width, v = (y + .5) / size.height;
      if (orientation.endsWith('-mirrored')) {
        if (orientation.startsWith('left') || orientation.startsWith('right')) v = 1 - v;
        else u = 1 - u;
      }
      let sx = u, sy = v;
      if (orientation.startsWith('down')) { sx = 1 - u; sy = 1 - v; }
      else if (orientation.startsWith('left')) { sx = 1 - v; sy = u; }
      else if (orientation.startsWith('right')) { sx = v; sy = 1 - u; }
      const from = (Math.min(height - 1, Math.floor(sy * height)) * width + Math.min(width - 1, Math.floor(sx * width))) * 4;
      const to = (y * size.width + x) * 4, alpha = source[from + 3] / 255;
      for (let c = 0; c < 3; c++) result[to + c] = background ? Math.round(source[from + c] * alpha + bg * (1 - alpha)) : source[from + c];
      result[to + 3] = background ? 255 : source[from + 3];
    }
  }
  return result;
}

function readGif(data, maximumBytes = LIMITS.gifBytes) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length < 14 || bytes.length > maximumBytes || String.fromCharCode(...bytes.slice(0, 6)).match(/^GIF8[79]a$/) === null
    || bytes[bytes.length - 1] !== 0x3b) throw failure('请选择完整的 GIF 文件，大小不超过 10 MB');
  // Check logical dimensions before the parser creates frame metadata.
  const w = bytes[6] | bytes[7] << 8, h = bytes[8] | bytes[9] << 8;
  if (!w || !h || w * h > 4000000) throw failure('GIF 画面不能超过 400 万像素');
  let reader;
  try { reader = new GifReader(bytes); } catch (_) { throw failure('GIF 文件损坏或格式不支持'); }
  const count = reader.numFrames();
  if (count < 2 || count > 600) throw failure('请选择 2 至 600 帧的 GIF 动图');
  if (count * w * h > 64 * 1048576) throw failure('GIF 画面过多，请先缩小尺寸或减少帧数');
  const frames = [];
  let duration = 0;
  for (let i = 0; i < count; i++) {
    const frame = reader.frameInfo(i);
    if (frame.x + frame.width > w || frame.y + frame.height > h || !frame.width || !frame.height) throw failure('GIF 帧范围无效');
    const delay = frame.delay < 2 ? 100 : frame.delay * 10;
    frames.push(Object.assign({}, frame, { start: duration, duration: delay }));
    duration += delay;
  }
  if (duration > 60000) throw failure('原动图不能超过 60 秒');
  const offset = 13 + bytes[11] * 3;
  const background = bytes[10] & 128 ? [bytes[offset], bytes[offset + 1], bytes[offset + 2], 255] : [0, 0, 0, 0];
  return { reader, frames, width: w, height: h, duration: duration / 1000, background };
}

function gifFrames(gif) {
  let pixels = new Uint8Array(gif.width * gif.height * 4), previous = null, snapshot = null, index = -1;
  if (gif.frames[0].transparent_index === null) for (let p = 0; p < pixels.length; p += 4) pixels.set(gif.background, p);
  function next() {
    if (index + 1 >= gif.frames.length) return null;
    if (previous && previous.disposal === 2) {
      const color = previous.transparent_index === null ? gif.background : [0, 0, 0, 0];
      for (let y = previous.y; y < previous.y + previous.height; y++) {
        for (let x = previous.x; x < previous.x + previous.width; x++) pixels.set(color, (y * gif.width + x) * 4);
      }
    } else if (previous && previous.disposal === 3 && snapshot) pixels = snapshot;
    const frame = gif.frames[++index];
    snapshot = frame.disposal === 3 ? pixels.slice() : null;
    try { gif.reader.decodeAndBlitFrameRGBA(index, pixels); } catch (_) { throw failure('GIF 画面解码失败'); }
    previous = frame;
    return { data: pixels, width: gif.width, height: gif.height, start: frame.start, duration: frame.duration };
  }
  let current;
  return {
    next,
    at(milliseconds) {
      if (!current) current = next();
      while (index + 1 < gif.frames.length && gif.frames[index + 1].start <= milliseconds) current = next();
      return current;
    },
  };
}

function gifWriter(size, options) {
  const encoder = GIFEncoder();
  let index = 0;
  return {
    write(rgba) {
      const format='rgb565';
      const palette = quantize(rgba, options.preserveAlpha?255:256, { format });
      let transparentIndex=-1;
      if(options.preserveAlpha){transparentIndex=palette.length;palette.push([0,0,0]);}
      const pixels = applyPalette(rgba, palette, format);
      if(options.preserveAlpha)for(let i=0;i<pixels.length;i++)if(rgba[i*4+3]<128)pixels[i]=transparentIndex;
      const end = index + 1 === options.frameCount ? options.duration : Math.min(options.duration, (index + 1) / options.fps);
      const start = Math.min(options.duration, index / options.fps);
      const delay = (Math.round(end * 100) - Math.round(start * 100)) * 10;
      encoder.writeFrame(pixels, size.width, size.height, { palette, delay, repeat: options.loop ? (Number.isInteger(options.repeat)&&options.repeat>=0?options.repeat:0) : -1, dispose: options.preserveAlpha?2:1,transparent:!!options.preserveAlpha,transparentIndex });
      index++;
      if (encoder.bytesView().byteLength > LIMITS.outputBytes) throw failure('GIF 超过 15 MB，请降低尺寸、帧率或时长');
    },
    finish() { encoder.finish(); return encoder.bytes(); },
  };
}

module.exports = { LIMITS, DEFAULTS, failure, settings, outputSize, resizeRGBA, readGif, gifFrames, gifWriter };
