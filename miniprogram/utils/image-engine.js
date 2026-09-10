const geometry = require('./geometry');

const DEFAULT_OPTIONS = {
  tool: 'compress', format: 'jpg', quality: 80, targetKB: 0,
  width: 1080, height: 1080, keepRatio: true, crop: null,
  rotation: 0, flipX: false, flipY: false,
  pixelSize: 24,
  gridRows: 3, gridCols: 3,
  watermarkText: 'LightPic', fontSize: 32, color: '#ffffff', opacity: 50,
  angle: -30, watermarkPosition: 'bottomRight',
  collageLayout: 'grid', columns: 2, gap: 12, background: '#ffffff',
};

const activeCanvases = new WeakSet();
const pixelSampleCache = new Map();
const PIXEL_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const PIXEL_CACHE_MAX_ENTRIES = 18;
let pixelSampleBytes = 0;
let latestPreviewKey = null;
const TOOL_NAMES = { compress: '压缩', crop: '裁剪', resize: '尺寸调整', watermark: '水印', grid: '切图', collage: '拼图', convert: '格式转换', pixelate: '像素化' };
const LIMIT_WARNING = '输出已缩放至设备安全范围（最长边 4096 像素、最多 1200 万像素）';

function createError(message, code) {
  const error = new Error(message);
  error.code = code || 'IMAGE_PROCESS_FAILED';
  return error;
}

function checkCancelled(signal) {
  if (signal && signal.aborted) throw createError('已取消图片处理', 'CANCELLED');
}

function normalizeError(error, fallback) {
  if (error instanceof Error) return error;
  const message = error && error.errMsg ? error.errMsg : fallback;
  return createError(message, /cancel/i.test(message || '') ? 'CANCELLED' : undefined);
}

function invoke(api, parameters, signal, timeout, waitForCompletion) {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    let finished = false;
    let timer;
    const settle = (error, result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (signal && signal.removeEventListener) signal.removeEventListener('abort', abort);
      if (error) reject(normalizeError(error, '图片处理失败'));
      else resolve(result);
    };
    const abort = () => settle(createError('已取消图片处理', 'CANCELLED'));
    timer = setTimeout(() => settle(createError('图片处理超时，请重试或选择较小图片', 'TIMEOUT')), timeout || 20000);
    if (!waitForCompletion && signal && signal.addEventListener) signal.addEventListener('abort', abort, { once: true });
    try {
      api(Object.assign({}, parameters, {
        success: (result) => {
          if (!waitForCompletion && signal && signal.aborted) abort();
          else settle(null, result);
        },
        fail: (error) => settle(error),
      }));
    } catch (error) {
      settle(error);
    }
  });
}

function platform() {
  if (typeof wx === 'undefined') throw createError('请在微信小程序中处理图片', 'UNSUPPORTED');
  return wx;
}

async function fileSize(path, signal) {
  const api = platform();
  const owner = typeof api.getFileInfo === 'function' ? api : api.getFileSystemManager();
  const result = await invoke(owner.getFileInfo.bind(owner), { filePath: path }, signal);
  if (!Number.isFinite(Number(result.size)) || Number(result.size) < 0) throw createError('无法读取图片文件大小');
  return Number(result.size);
}

async function getImageInfo(path) {
  if (!path || typeof path !== 'string') throw createError('图片路径无效');
  const api = platform();
  const info = await invoke(api.getImageInfo.bind(api), { src: path });
  geometry.positiveNumber(info.width, '图片宽度');
  geometry.positiveNumber(info.height, '图片高度');
  let localPath = info.path || path;
  // WeChat sometimes strips the leading slash from files in the app package.
  if (path.startsWith('/') && !localPath.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(localPath)) localPath = path;
  return { path: localPath, width: info.width, height: info.height, size: await fileSize(localPath) };
}

function loadImage(canvas, path, signal) {
  checkCancelled(signal);
  return new Promise((resolve, reject) => {
    const image = canvas.createImage();
    let finished = false;
    let timer;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      image.onload = null;
      image.onerror = null;
      if (signal && signal.removeEventListener) signal.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(image);
    };
    const abort = () => finish(createError('已取消图片处理', 'CANCELLED'));
    timer = setTimeout(() => finish(createError('图片加载超时，请重新选择', 'TIMEOUT')), 15000);
    if (signal && signal.addEventListener) signal.addEventListener('abort', abort, { once: true });
    image.onload = () => signal && signal.aborted ? abort() : finish();
    image.onerror = () => finish(createError('图片无法解码，请尝试 JPG 或 PNG 文件', 'IMAGE_DECODE_FAILED'));
    try { image.src = path; } catch (error) { finish(normalizeError(error, '图片加载失败')); }
  });
}

function setupCanvas(canvas, dimensions, options, forceBackground) {
  canvas.width = dimensions.width;
  canvas.height = dimensions.height;
  const context = canvas.getContext('2d');
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = 'high';
  if (options.format === 'jpg' || forceBackground) {
    context.fillStyle = options.background;
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  return context;
}

function drawTransformed(context, image, source, dimensions, options) {
  const rotated = options.rotation % 180 !== 0;
  const drawWidth = rotated ? dimensions.height : dimensions.width;
  const drawHeight = rotated ? dimensions.width : dimensions.height;
  context.save();
  context.imageSmoothingEnabled = source.width !== drawWidth || source.height !== drawHeight;
  context.translate(dimensions.width / 2, dimensions.height / 2);
  context.rotate(options.rotation * Math.PI / 180);
  context.scale(options.flipX ? -1 : 1, options.flipY ? -1 : 1);
  context.drawImage(image, source.x, source.y, source.width, source.height, -drawWidth / 2, -drawHeight / 2, drawWidth, drawHeight);
  context.restore();
}

function rememberPixelSamples(key, colors, preview) {
  if (preview) latestPreviewKey = key;
  if (pixelSampleCache.has(key)) {
    pixelSampleCache.delete(key);
    pixelSampleCache.set(key, colors);
    return;
  }
  if (colors.byteLength > PIXEL_CACHE_MAX_BYTES) return;
  for (const [oldKey, oldColors] of pixelSampleCache) {
    if (pixelSampleBytes + colors.byteLength <= PIXEL_CACHE_MAX_BYTES && pixelSampleCache.size < PIXEL_CACHE_MAX_ENTRIES) break;
    if (oldKey === latestPreviewKey) continue;
    pixelSampleCache.delete(oldKey);
    pixelSampleBytes -= oldColors.byteLength;
  }
  if (pixelSampleBytes + colors.byteLength > PIXEL_CACHE_MAX_BYTES) return;
  pixelSampleCache.set(key, colors);
  pixelSampleBytes += colors.byteLength;
}

function drawPixelated(canvas, image, source, dimensions, options, sampling) {
  const reference = sampling.outputSize || dimensions;
  const identity = sampling.source;
  const columns = Math.max(1, Math.ceil(reference.width / options.pixelSize));
  const rows = Math.max(1, Math.ceil(reference.height / options.pixelSize));
  const key = JSON.stringify([identity.path, identity.id, identity.width, identity.height, identity.size,
    source.x, source.y, source.width, source.height, columns, rows,
    options.rotation, !!options.flipX, !!options.flipY, options.format, options.background]);
  // Share only the small color grid: native GPU/CPU resampling can differ after repeated readbacks.
  let colors = pixelSampleCache.get(key);
  if (!colors) {
    const sample = setupCanvas(canvas, { width: columns, height: rows }, options);
    drawTransformed(sample, image, source, { width: columns, height: rows }, options);
    // Retain the sampled colors before resizing clears this canvas's backing store.
    colors = sample.getImageData(0, 0, columns, rows).data;
  }
  checkCancelled(options.signal);
  const context = setupCanvas(canvas, dimensions, options);
  context.imageSmoothingEnabled = false;
  for (let row = 0; row < rows; row += 1) {
    checkCancelled(options.signal);
    const top = Math.floor(row * dimensions.height / rows);
    const bottom = Math.floor((row + 1) * dimensions.height / rows);
    if (top === bottom) continue;
    for (let column = 0; column < columns; column += 1) {
      const left = Math.floor(column * dimensions.width / columns);
      const right = Math.floor((column + 1) * dimensions.width / columns);
      const offset = (row * columns + column) * 4;
      if (left === right || colors[offset + 3] === 0) continue;
      context.fillStyle = `rgba(${colors[offset]},${colors[offset + 1]},${colors[offset + 2]},${colors[offset + 3] / 255})`;
      context.fillRect(left, top, right - left, bottom - top);
    }
  }
  rememberPixelSamples(key, colors, sampling.preview);
}

function drawWatermark(context, dimensions, options) {
  const text = String(options.watermarkText || '').trim().slice(0, 100);
  if (!text) throw createError('请输入水印文字');
  const fontSize = Math.min(geometry.positiveNumber(options.fontSize, '字号'), 400, dimensions.width / 2, dimensions.height / 2);
  const opacity = Number(options.opacity);
  const angle = Number(options.angle);
  if (!Number.isFinite(opacity) || opacity < 0 || opacity > 100) throw createError('水印透明度必须在 0 至 100 之间');
  if (!Number.isFinite(angle)) throw createError('水印角度无效');
  context.save();
  context.font = `600 ${fontSize}px sans-serif`;
  context.fillStyle = options.color;
  context.globalAlpha = opacity / 100;
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  const textWidth = Math.min(context.measureText(text).width, dimensions.width * 0.88);
  const radians = angle * Math.PI / 180;
  const rotatedWidth = Math.abs(Math.cos(radians)) * textWidth + Math.abs(Math.sin(radians)) * fontSize;
  const rotatedHeight = Math.abs(Math.sin(radians)) * textWidth + Math.abs(Math.cos(radians)) * fontSize;
  const fitScale = Math.min(1, dimensions.width * 0.88 / rotatedWidth, dimensions.height * 0.88 / rotatedHeight);
  const boundWidth = rotatedWidth * fitScale;
  const boundHeight = rotatedHeight * fitScale;
  const stamp = (x, y) => {
    context.save();
    context.translate(x, y);
    context.rotate(radians);
    context.scale(fitScale, fitScale);
    context.fillText(text, 0, 0, dimensions.width * 0.88);
    context.restore();
  };
  if (options.watermarkPosition === 'tile') {
    const stepX = Math.max(boundWidth + fontSize * 2, dimensions.width / 12);
    const stepY = Math.max(boundHeight + fontSize * 2, dimensions.height / 12);
    for (let row = 0, y = stepY / 2; y < dimensions.height; row += 1, y += stepY) {
      for (let x = (row % 2 ? stepX : stepX / 2); x < dimensions.width; x += stepX) stamp(x, y);
    }
  } else if (options.watermarkPosition === 'center') {
    stamp(dimensions.width / 2, dimensions.height / 2);
  } else {
    const padding = Math.max(4, Math.min(dimensions.width, dimensions.height) * 0.035);
    stamp(Math.max(dimensions.width / 2, dimensions.width - boundWidth / 2 - padding), Math.max(dimensions.height / 2, dimensions.height - boundHeight / 2 - padding));
  }
  context.restore();
}

async function exportCanvas(canvas, options, quality) {
  checkCancelled(options.signal);
  const api = platform();
  const result = await invoke(api.canvasToTempFilePath.bind(api), {
    canvas, x: 0, y: 0, width: canvas.width, height: canvas.height,
    destWidth: canvas.width, destHeight: canvas.height,
    fileType: options.format, quality,
  }, options.signal, 20000, true);
  if (!result.tempFilePath) throw createError('图片导出失败，未生成文件');
  try {
    return { path: result.tempFilePath, width: canvas.width, height: canvas.height, size: await fileSize(result.tempFilePath, options.signal), format: options.format };
  } catch (error) {
    removeTemporary(result.tempFilePath);
    throw error;
  }
}

function removeTemporary(path) {
  try {
    const fs = platform().getFileSystemManager();
    if (typeof fs.unlink === 'function') fs.unlink({ filePath: path, fail() {} });
  } catch (error) { /* Temporary files also expire when WeChat clears its cache. */ }
}

async function compressToTarget(canvas, dimensions, options, draw) {
  const target = Number(options.targetKB) * 1024;
  const maxQuality = options.quality / 100;
  const minQuality = Math.min(0.12, maxQuality);
  const paths = [];
  let selected;
  let succeeded = false;
  const attempt = async (quality) => {
    const result = await exportCanvas(canvas, options, quality);
    paths.push(result.path);
    if (!selected || result.size < selected.size) selected = result;
    return result;
  };
  try {
    let current = dimensions;
    for (let shrink = 0; shrink < 9; shrink += 1) {
      checkCancelled(options.signal);
      draw(current);
      let candidate = await attempt(maxQuality);
      if (!target || candidate.size <= target) { selected = candidate; break; }
      if (options.format === 'jpg' && maxQuality > minQuality) {
        const smallest = await attempt(minQuality);
        if (smallest.size <= target) {
          let low = minQuality;
          let high = maxQuality;
          selected = smallest;
          for (let step = 0; step < 6; step += 1) {
            const quality = (low + high) / 2;
            candidate = await attempt(quality);
            if (candidate.size <= target) { low = quality; selected = candidate; }
            else high = quality;
          }
          break;
        }
        candidate = smallest;
      }
      const scale = Math.min(0.85, Math.sqrt(target / candidate.size) * 0.92);
      const next = { width: Math.max(1, Math.floor(current.width * scale)), height: Math.max(1, Math.floor(current.height * scale)) };
      if (next.width === current.width && next.height === current.height) break;
      current = next;
    }
    if (target && selected.size > target) selected.warning = `未能达到 ${options.targetKB} KB，当前最小为 ${(selected.size / 1024).toFixed(1)} KB`;
    succeeded = true;
    return selected;
  } finally {
    paths.forEach((path) => { if (!succeeded || !selected || path !== selected.path) removeTemporary(path); });
  }
}

function outputDimensions(source, options) {
  const natural = geometry.rotatedDimensions(source.width, source.height, options.rotation);
  if (options.tool !== 'resize') return geometry.fitDimensions(natural.width, natural.height);
  const width = geometry.positiveNumber(options.width, '目标宽度');
  const height = geometry.positiveNumber(options.height, '目标高度');
  if (!options.keepRatio) return geometry.fitDimensions(width, height);
  const scale = Math.min(width / natural.width, height / natural.height);
  return geometry.fitDimensions(natural.width * scale, natural.height * scale);
}

function optionsWithDefaults(options) {
  const value = Object.assign({}, DEFAULT_OPTIONS, options);
  if (!TOOL_NAMES[value.tool]) throw createError('不支持的图片处理工具');
  if (value.format !== 'jpg' && value.format !== 'png') throw createError('导出格式只支持 JPG 和 PNG');
  value.quality = Number(value.quality);
  if (!Number.isFinite(value.quality) || value.quality < 1 || value.quality > 100) throw createError('质量必须在 1 至 100 之间');
  value.targetKB = Number(value.targetKB);
  if (!Number.isFinite(value.targetKB) || value.targetKB < 0) throw createError('目标体积必须是非负数字');
  value.rotation = geometry.normalizedRotation(value.rotation);
  if (!/^#[0-9a-f]{6}$/i.test(value.background)) throw createError('背景颜色格式无效');
  if (value.tool === 'watermark' && !/^#[0-9a-f]{6}$/i.test(value.color)) throw createError('水印颜色格式无效');
  if (value.tool === 'collage' && !['grid', 'horizontal', 'vertical'].includes(value.collageLayout)) throw createError('拼图布局无效');
  if (value.tool === 'pixelate') {
    value.pixelSize = Number(value.pixelSize);
    if (!Number.isInteger(value.pixelSize) || value.pixelSize < 2 || value.pixelSize > 256) throw createError('像素块大小必须是 2 至 256 的整数');
  }
  return value;
}

function validateCanvas(canvas) {
  if (!canvas || typeof canvas.createImage !== 'function' || typeof canvas.getContext !== 'function') throw createError('画布尚未就绪，请稍后再试');
  if (activeCanvases.has(canvas)) throw createError('正在处理图片，请等待完成', 'BUSY');
}

function validateSource(source) {
  if (!source || !source.path || typeof source.path !== 'string') throw createError('图片路径无效');
  geometry.positiveNumber(source.width, '图片宽度');
  geometry.positiveNumber(source.height, '图片高度');
  if (source.width * source.height > 64000000) throw createError('原图超过 6400 万像素，请先降低分辨率以避免设备内存不足');
}

async function renderPixelatedPreview(canvas, source, inputOptions, maxEdge = 720) {
  validateCanvas(canvas);
  validateSource(source);
  const options = optionsWithDefaults(Object.assign({}, inputOptions, { tool: 'pixelate' }));
  const edge = Math.min(720, geometry.positiveNumber(maxEdge, '预览尺寸'));
  checkCancelled(options.signal);
  const crop = geometry.clampCrop(null, source.width, source.height);
  const output = outputDimensions(crop, options);
  const dimensions = geometry.fitDimensions(output.width, output.height, { maxEdge: edge });
  activeCanvases.add(canvas);
  try {
    const image = await loadImage(canvas, source.path, options.signal);
    drawPixelated(canvas, image, crop, dimensions, options, { outputSize: output, source, preview: true });
    return { width: dimensions.width, height: dimensions.height };
  } finally {
    activeCanvases.delete(canvas);
  }
}

function attachInfo(result, image, label, limited) {
  result.label = label;
  result.sourceId = image.id;
  result.sourceName = image.name || '';
  if (limited) result.warning = [result.warning, LIMIT_WARNING].filter(Boolean).join('；');
  return result;
}

async function processImages(canvas, images, inputOptions, onProgress) {
  validateCanvas(canvas);
  const options = optionsWithDefaults(inputOptions);
  if (!Array.isArray(images) || !images.length) throw createError('请先选择图片');
  if (images.length > 9) throw createError('一次最多处理 9 张图片');
  checkCancelled(options.signal);
  const sources = ['crop', 'grid'].includes(options.tool) ? images.slice(0, 1) : images;
  sources.forEach(validateSource);
  activeCanvases.add(canvas);
  const results = [];
  const progress = (completed, total, label) => {
    if (typeof onProgress === 'function') onProgress({ completed, total, label });
  };
  try {
    if (options.tool === 'collage') {
      const plan = geometry.collagePlan(sources.length, options);
      const context = setupCanvas(canvas, plan, options, true);
      for (let index = 0; index < sources.length; index += 1) {
        checkCancelled(options.signal);
        const source = sources[index];
        const image = await loadImage(canvas, source.path, options.signal);
        const cell = plan.cells[index];
        const crop = geometry.coverRect(source.width, source.height, cell.width, cell.height);
        context.imageSmoothingEnabled = crop.width !== cell.width || crop.height !== cell.height;
        context.drawImage(image, crop.x, crop.y, crop.width, crop.height, cell.x, cell.y, cell.width, cell.height);
        progress(index + 1, sources.length + 1, `正在拼接第 ${index + 1} 张`);
      }
      results.push(attachInfo(await exportCanvas(canvas, options, options.quality / 100), sources[0], `${sources.length} 张拼图`, plan.limited));
      progress(sources.length + 1, sources.length + 1, '拼图完成');
      return results;
    }
    for (let index = 0; index < sources.length; index += 1) {
      checkCancelled(options.signal);
      const source = sources[index];
      const image = await loadImage(canvas, source.path, options.signal);
      const rects = options.tool === 'grid'
        ? geometry.gridRects(source.width, source.height, options.gridRows, options.gridCols)
        : [geometry.clampCrop(options.tool === 'crop' ? options.crop : null, source.width, source.height)];
      for (let part = 0; part < rects.length; part += 1) {
        checkCancelled(options.signal);
        const crop = rects[part];
        const dimensions = outputDimensions(crop, options);
        const draw = (size) => {
          if (options.tool === 'pixelate') {
            drawPixelated(canvas, image, crop, size, options, { source });
            return;
          }
          const context = setupCanvas(canvas, size, options);
          drawTransformed(context, image, crop, size, options);
          if (options.tool === 'watermark') drawWatermark(context, size, options);
        };
        let result;
        if (options.tool === 'compress') result = await compressToTarget(canvas, dimensions, options, draw);
        else {
          draw(dimensions);
          result = await exportCanvas(canvas, options, options.quality / 100);
        }
        const label = options.tool === 'grid' ? `切图 ${part + 1}` : `${source.name || `图片 ${index + 1}`} · ${TOOL_NAMES[options.tool]}`;
        results.push(attachInfo(result, source, label, dimensions.limited));
        progress(options.tool === 'grid' ? part + 1 : index + 1, options.tool === 'grid' ? rects.length : sources.length, label);
      }
    }
    return results;
  } catch (error) {
    const failure = normalizeError(error, '图片处理失败');
    failure.partialResults = results;
    throw failure;
  } finally {
    activeCanvases.delete(canvas);
  }
}

module.exports = { DEFAULT_OPTIONS, getImageInfo, processImages, renderPixelatedPreview };
