const codec = require('./motion-codec');
const pendingCanvases = new WeakSet();
let serial = 0;
const error = codec.failure;
const pause = () => new Promise((resolve) => setTimeout(resolve, 8));
function closeNative(promise) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 3000);
    Promise.resolve(promise).then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

function cancelled(signal) { if (signal && signal.aborted) throw error('转换已取消', 'CANCELLED'); }
function localPath(path) {
  return typeof path === 'string' && (path.startsWith(wx.env.USER_DATA_PATH + '/') || /^wxfile:\/\//.test(path) || /^https?:\/\/tmp\//.test(path));
}
function invoke(method, args = {}, timeout = 20000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => { settled = true; reject(error('读取媒体文件超时', 'TIMEOUT')); }, timeout);
    try {
      method(Object.assign({}, args, {
        success: (value) => { if (!settled) { settled = true; clearTimeout(timer); resolve(value); } },
        fail: () => { if (!settled) { settled = true; clearTimeout(timer); reject(error('无法读取媒体文件，请重新选择')); } },
      }));
    } catch (_) { clearTimeout(timer); reject(error('当前微信不支持此操作，请升级微信后重试', 'UNSUPPORTED')); }
  });
}

function waitNative(promise, context, late) {
  if (!promise || typeof promise.then !== 'function') throw error('请升级微信后使用视频转换', 'UNSUPPORTED');
  return new Promise((resolve, reject) => {
    let done = false;
    const finish = (problem, value) => {
      if (done) { if (!problem && late) late(value); return; }
      done = true; clearTimeout(timer); clearInterval(watcher);
      if (problem) reject(problem); else resolve(value);
    };
    const timer = setTimeout(() => finish(error('媒体处理超时，请缩短片段后重试', 'TIMEOUT')), 30000);
    const watcher = setInterval(() => {
      if (context.signal && context.signal.aborted) finish(error('转换已取消', 'CANCELLED'));
    }, 60);
    promise.then((value) => finish(null, value), () => finish(error('媒体处理失败，请更换文件或升级微信')));
  });
}

async function fileInfo(path) {
  if (!localPath(path)) throw error('只支持本地媒体文件');
  return invoke(wx.getFileSystemManager().getFileInfo.bind(wx.getFileSystemManager()), { filePath: path, digestAlgorithm: 'md5' });
}

async function inspect(path, kind, name = '') {
  const stat = await fileInfo(path);
  if (!Number.isSafeInteger(stat.size) || stat.size <= 0 || stat.size > codec.LIMITS.inputBytes) throw error('请选择不超过 50 MB 的有效文件');
  if (kind === 'gif') {
    if (stat.size > codec.LIMITS.gifBytes) throw error('GIF 文件不能超过 10 MB');
    const gif = codec.readGif(wx.getFileSystemManager().readFileSync(path));
    if (gif.duration < .2) throw error('请选择至少 0.2 秒的 GIF 动图');
    return { path, kind, name: name || 'GIF 动图', width: gif.width, height: gif.height, duration: gif.duration, size: stat.size, gif };
  }
  if (kind !== 'video' || typeof wx.getVideoInfo !== 'function') throw error('当前微信不支持读取视频', 'UNSUPPORTED');
  const info = await invoke(wx.getVideoInfo.bind(wx), { src: path });
  if (!Number.isFinite(info.duration) || info.duration < .2 || info.duration > 60) throw error('请选择时长 0.2 至 60 秒的视频');
  if (!Number.isInteger(info.width) || !Number.isInteger(info.height) || info.width < 1 || info.height < 1
    || info.width * info.height > 8388608 || Math.max(info.width, info.height) > 4096) throw error('请选择 4K 以内的视频');
  return { path, kind, name: name || '视频文件', width: info.width, height: info.height, duration: info.duration, size: stat.size, orientation: info.orientation || 'up' };
}

function cleanup(paths) {
  for (const path of paths || []) if (localPath(path)) {
    try { wx.getFileSystemManager().unlink({ filePath: path, fail() {} }); } catch (_) { /* Already removed. */ }
  }
}

function runContext(canvas, signal, onProgress) {
  const files = [];
  return {
    canvas, signal, files, closed: false,
    track(path) { files.push(path); if (this.closed) cleanup([path]); return path; },
    progress(label, completed, total) { cancelled(signal); if (onProgress) onProgress({ label, completed, total }); },
    async png(frame) {
      cancelled(signal);
      if (pendingCanvases.has(canvas)) throw error('画布仍在导出，请稍后重试', 'BUSY');
      canvas.width = frame.width; canvas.height = frame.height;
      const ctx = canvas.getContext('2d'), image = ctx.createImageData(frame.width, frame.height);
      image.data.set(frame.data); ctx.putImageData(image, 0, 0);
      pendingCanvases.add(canvas);
      const output = await new Promise((resolve, reject) => {
        let done = false;
        const timer = setTimeout(() => { done = true; reject(error('画面导出超时，请重试', 'TIMEOUT')); }, 20000);
        try {
          wx.canvasToTempFilePath({ canvas, fileType: 'png', width: frame.width, height: frame.height,
            destWidth: frame.width, destHeight: frame.height,
            success: (result) => {
              clearTimeout(timer); pendingCanvases.delete(canvas);
              if (done) { cleanup([result.tempFilePath]); return; }
              done = true; this.track(result.tempFilePath); resolve(result.tempFilePath);
            },
            fail: () => { clearTimeout(timer); pendingCanvases.delete(canvas); if (!done) { done = true; reject(error('无法导出画面，请重试')); } },
          });
        } catch (_) { clearTimeout(timer); pendingCanvases.delete(canvas); reject(error('画布导出失败')); }
      });
      cancelled(signal);
      const info = await fileInfo(output);
      return { path: output, width: frame.width, height: frame.height, size: info.size };
    },
  };
}

async function withDecoder(path, context, action) {
  if (typeof wx.createVideoDecoder !== 'function') throw error('当前微信不支持视频解码，请升级微信', 'UNSUPPORTED');
  let decoder;
  try {
    decoder = wx.createVideoDecoder();
    let ended = false;
    decoder.on('ended', () => { ended = true; });
    await waitNative(decoder.start({ source: path, mode: 1, abortAudio: true }), context);
    async function frame(allowEnd = false) {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        cancelled(context.signal);
        const value = decoder.getFrameData();
        if (value) return value;
        if (allowEnd && ended) return null;
        await pause();
      }
      throw error('视频解码超时，请更换文件', 'TIMEOUT');
    }
    return await action(decoder, frame);
  } catch (problem) {
    if (problem.code) throw problem;
    throw error('此设备无法解码视频，请在手机微信中重试', 'UNSUPPORTED');
  } finally {
    if (decoder) { try { await closeNative(decoder.remove()); } catch (_) { /* Native decoder already stopped. */ } }
  }
}

async function videoToGif(source, options, context) {
  const size = codec.outputSize(source.width, source.height, options.edge, source.orientation);
  const writer = codec.gifWriter(size, options);
  await withDecoder(source.path, context, async (decoder, nextFrame) => {
    for (let i = 0; i < options.frameCount; i++) {
      context.progress('转换 GIF', i, options.frameCount);
      await waitNative(decoder.seek(Math.round((options.start + i / options.fps) * 1000)), context);
      const frame = await nextFrame();
      writer.write(codec.resizeRGBA(frame, size, source.orientation, '#ffffff'));
      await pause();
    }
  });
  const bytes = writer.finish();
  const path = context.track(`${wx.env.USER_DATA_PATH}/lightpic-motion-${Date.now()}-${++serial}.gif`);
  wx.getFileSystemManager().writeFileSync(path, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  const gif = codec.readGif(bytes, codec.LIMITS.outputBytes), iterator = codec.gifFrames(gif), frames = [];
  for (let frame = iterator.next(); frame; frame = iterator.next()) {
    context.progress('准备检测画面', frames.length, gif.frames.length);
    frames.push(await context.png(frame));
  }
  return { path, format: 'gif', width: size.width, height: size.height, duration: gif.duration, frameCount: frames.length, frames };
}

function webglRenderer(canvas, size) {
  canvas.width = size.width; canvas.height = size.height;
  const gl = canvas.getContext('webgl', { alpha: false, preserveDrawingBuffer: true });
  if (!gl) throw error('当前设备不支持视频导出', 'UNSUPPORTED');
  const shaders = [];
  const shader = (type, source) => {
    const value = gl.createShader(type); shaders.push(value); gl.shaderSource(value, source); gl.compileShader(value);
    if (!gl.getShaderParameter(value, gl.COMPILE_STATUS)) throw error('无法初始化视频画布');
    return value;
  };
  const program = gl.createProgram();
  gl.attachShader(program, shader(gl.VERTEX_SHADER, 'attribute vec2 p;attribute vec2 t;varying vec2 uv;void main(){gl_Position=vec4(p,0.,1.);uv=t;}'));
  gl.attachShader(program, shader(gl.FRAGMENT_SHADER, 'precision mediump float;varying vec2 uv;uniform sampler2D img;void main(){gl_FragColor=texture2D(img,uv);}'));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw error('无法初始化视频画布');
  gl.useProgram(program);
  const buffer = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,0,1, 1,-1,1,1, -1,1,0,0, 1,1,1,0]), gl.STATIC_DRAW);
  for (const [name, offset] of [['p', 0], ['t', 8]]) {
    const attribute = gl.getAttribLocation(program, name); gl.enableVertexAttribArray(attribute); gl.vertexAttribPointer(attribute, 2, gl.FLOAT, false, 16, offset);
  }
  const texture = gl.createTexture(); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.uniform1i(gl.getUniformLocation(program, 'img'), 0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.viewport(0, 0, size.width, size.height);
  return {
    draw(rgba) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size.width, size.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.flush();
      if (gl.isContextLost()) throw error('视频画布已中断，请重试');
    },
    destroy() { gl.deleteTexture(texture); gl.deleteBuffer(buffer); for (const value of shaders) gl.deleteShader(value); gl.deleteProgram(program); },
  };
}

async function gifToVideo(source, options, context) {
  if (typeof wx.createMediaRecorder !== 'function' || typeof wx.createOffscreenCanvas !== 'function') throw error('请升级微信后使用 GIF 转视频', 'UNSUPPORTED');
  const size = codec.outputSize(source.width, source.height, options.edge, 'up', true);
  const canvas = wx.createOffscreenCanvas({ type: 'webgl', width: size.width, height: size.height });
  const renderer = webglRenderer(canvas, size), iterator = codec.gifFrames(source.gif);
  let recorder;
  let path;
  try {
    recorder = wx.createMediaRecorder(canvas, { fps: options.fps, width: size.width, height: size.height, videoBitsPerSecond: 1200, duration: Math.max(5, Math.ceil(options.duration)) });
    await waitNative(recorder.start(), context);
    for (let i = 0; i < options.frameCount; i++) {
      context.progress('转换 MP4', i, options.frameCount);
      const rgba = codec.resizeRGBA(iterator.at((options.start + i / options.fps) * 1000), size, 'up', options.background);
      let renderError;
      await waitNative(recorder.requestFrame(() => { try { renderer.draw(rgba); } catch (problem) { renderError = problem; } }), context);
      if (renderError) throw renderError;
    }
    const output = await waitNative(recorder.stop(), context, (result) => { if (result && result.tempFilePath) { context.track(result.tempFilePath); cleanup([result.tempFilePath]); } });
    if (!output || !localPath(output.tempFilePath)) throw error('未能生成视频文件');
    path = context.track(output.tempFilePath);
  } finally {
    if (recorder) { try { await closeNative(recorder.destroy()); } catch (_) { /* Native recorder already closed. */ } }
    renderer.destroy();
  }
  const info = await invoke(wx.getVideoInfo.bind(wx), { src: path });
  if (!info.duration || info.duration > 10.25 || info.width !== size.width || info.height !== size.height
    || Math.abs(info.duration - options.frameCount / options.fps) > 1 / options.fps + .025) throw error('生成视频的时长或尺寸异常，请重试');
  const frames = [];
  await withDecoder(path, context, async (_, nextFrame) => {
    for (let frame = await nextFrame(true); frame; frame = await nextFrame(true)) {
      if (frames.length >= codec.LIMITS.frames) throw error('生成视频的帧数超出安全范围，请降低帧率或时长');
      if (frame.width !== size.width || frame.height !== size.height) throw error('生成视频的画面尺寸异常');
      if (!frame.data || frame.data.byteLength !== size.width * size.height * 4) throw error('生成视频的画面数据不完整');
      context.progress('准备检测画面', frames.length, options.frameCount);
      frames.push(await context.png({ data: new Uint8Array(frame.data), width: frame.width, height: frame.height }));
    }
  });
  if (frames.length < 2 || Math.abs(frames.length - options.frameCount) > 1) throw error('生成视频画面不完整，请重试');
  return { path, format: 'mp4', width: info.width, height: info.height, duration: info.duration, frameCount: frames.length, frames };
}

async function gifOptimize(source,options,context){
  const size=codec.outputSize(source.width,source.height,options.edge);
  const writer=codec.gifWriter(size,Object.assign({},options,{duration:options.outputDuration,preserveAlpha:true,repeat:source.gif.reader.loopCount()})),iterator=codec.gifFrames(source.gif);
  for(let i=0;i<options.frameCount;i++){
    context.progress('优化 GIF',i,options.frameCount);
    const frame=iterator.at((options.start+i/options.fps*options.speed)*1000);
    writer.write(codec.resizeRGBA(frame,size));await pause();
  }
  const bytes=writer.finish(),path=context.track(`${wx.env.USER_DATA_PATH}/lightpic-motion-${Date.now()}-${++serial}.gif`);
  wx.getFileSystemManager().writeFileSync(path,bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength));
  const gif=codec.readGif(bytes,codec.LIMITS.outputBytes),frames=[],decoded=codec.gifFrames(gif);
  for(let frame=decoded.next();frame;frame=decoded.next()){context.progress('准备检测画面',frames.length,gif.frames.length);frames.push(await context.png(frame));}
  return{path,format:'gif',width:size.width,height:size.height,duration:gif.duration,frameCount:frames.length,frames};
}

async function extractFrames(source,options,context){
  const size=codec.outputSize(source.width,source.height,options.edge,source.orientation),frames=[];let bytes=0;
  const add=async frame=>{const output=await context.png({data:codec.resizeRGBA(frame,size,source.orientation),width:size.width,height:size.height});frames.push(output);bytes+=output.size;if(bytes>60*1048576)throw error('拆分图片超过 60 MB，请缩短片段或降低尺寸');};
  if(options.operation==='snapshot'){
    await withDecoder(source.path,context,async(decoder,nextFrame)=>{await waitNative(decoder.seek(Math.round(options.start*1000)),context);await add(await nextFrame());});
  }else{
    const iterator=codec.gifFrames(source.gif),start=options.start*1000,end=(options.start+options.duration)*1000;
    for(let frame=iterator.next();frame;frame=iterator.next()){
      if(frame.start>=end)break;if(frame.start+frame.duration<=start)continue;
      if(frames.length>=codec.LIMITS.frames)throw error('拆分超过 150 帧，请缩短片段');
      context.progress('拆分 GIF 帧',frames.length,Math.min(source.gif.frames.length,codec.LIMITS.frames));await add(frame);
    }
  }
  if(!frames.length)throw error('片段中没有可导出的画面');
  return{path:frames[0].path,format:'frames',width:size.width,height:size.height,duration:options.operation==='snapshot'?0:options.duration,frameCount:frames.length,frames,size:bytes};
}

async function convert(source, values, { canvas, signal, onProgress } = {}) {
  cancelled(signal);
  if (!source || !localPath(source.path)) throw error('请先选择本地视频或 GIF');
  const options = codec.settings(source, values), context = runContext(canvas, signal, onProgress);
  try {
    if(options.operation!=='convert'&&((options.operation==='snapshot')!==(source.kind==='video')))throw error('文件类型与处理方式不匹配');
    const result = await (['snapshot','frames'].includes(options.operation)?extractFrames(source,options,context)
      :options.operation==='optimize'?gifOptimize(source,options,context):source.kind === 'video' ? videoToGif(source, options, context) : gifToVideo(source, options, context));
    cancelled(signal);
    const stat = await fileInfo(result.path);
    if (!stat.size || result.format!=='frames'&&stat.size > codec.LIMITS.outputBytes) throw error('成品超过 15 MB，请降低尺寸、帧率或时长');
    return Object.assign(result, { size:result.format==='frames'?result.size:stat.size, files: context.files });
  } catch (problem) { context.closed = true; cleanup(context.files); throw problem; }
}

module.exports = { inspect, convert, cleanup, fileInfo, localPath };
