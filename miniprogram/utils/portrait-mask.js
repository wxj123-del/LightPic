const MODEL = Object.freeze({ path: '/models/selfie-segmentation.json', width: 256, height: 256,
  input: 'pixel_values', output: 'alphas', sha256: '3241ac4ad8aa35bdaf33946776db29f7c283a413aa0b0dacb9483594b4531aad' });
const MAX_EDGE = 1280;

function validateRaster(raster) {
  if (!raster || !Number.isInteger(raster.width) || !Number.isInteger(raster.height) ||
    raster.width < 1 || raster.height < 1 || raster.width > MAX_EDGE || raster.height > MAX_EDGE ||
    !raster.data || raster.data.length !== raster.width * raster.height * 4) throw new Error('人像图片数据无效');
}
function axis(at, sourceSize, targetSize) {
  const value = Math.max(0, Math.min(sourceSize - 1, (at + 0.5) * sourceSize / targetSize - 0.5));
  const start = Math.floor(value);
  return [start, Math.min(sourceSize - 1, start + 1), value - start];
}
function prepareInput(raster) {
  validateRaster(raster);
  const { width, height } = MODEL; const plane = width * height;
  const values = new Float32Array(plane * 3);
  const xs = Array.from({ length: width }, (_, x) => axis(x, raster.width, width));
  for (let y = 0; y < height; y++) {
    const [y0, y1, fy] = axis(y, raster.height, height);
    for (let x = 0; x < width; x++) {
      const [x0, x1, fx] = xs[x]; const positions = [y0 * raster.width + x0, y0 * raster.width + x1, y1 * raster.width + x0, y1 * raster.width + x1];
      for (let c = 0; c < 3; c++) {
        const samples = positions.map((position) => {
          const p = position * 4; const alpha = raster.data[p + 3] / 255;
          return raster.data[p + c] * alpha + 255 * (1 - alpha);
        });
        values[c * plane + y * width + x] = ((samples[0] * (1 - fx) + samples[1] * fx) * (1 - fy) +
          (samples[2] * (1 - fx) + samples[3] * fx) * fy) / 255;
      }
    }
  }
  return values;
}
function readAlpha(tensor) {
  const shape = tensor && (tensor.shape || tensor.dims);
  if (!tensor || tensor.type !== 'float32' || !shape || shape.join(',') !== '1,1,256,256') throw new Error('抠图模型输出格式不兼容');
  const values = tensor.data instanceof Float32Array ? tensor.data : tensor.data instanceof ArrayBuffer ? new Float32Array(tensor.data) : null;
  if (!values || values.length !== MODEL.width * MODEL.height || values.some((v) => !Number.isFinite(v) || v < -0.01 || v > 1.01)) throw new Error('抠图模型返回了无效结果');
  return values;
}
function resizeMask(values, raster) {
  validateRaster(raster);
  if (!values || values.length !== MODEL.width * MODEL.height) throw new Error('抠图蒙版尺寸不匹配');
  const mask = new Uint8ClampedArray(raster.width * raster.height);
  const xs = Array.from({ length: raster.width }, (_, x) => axis(x, MODEL.width, raster.width));
  for (let y = 0; y < raster.height; y++) {
    const [y0, y1, fy] = axis(y, MODEL.height, raster.height);
    for (let x = 0; x < raster.width; x++) {
      const [x0, x1, fx] = xs[x];
      const value = (values[y0 * MODEL.width + x0] * (1 - fx) + values[y0 * MODEL.width + x1] * fx) * (1 - fy) +
        (values[y1 * MODEL.width + x0] * (1 - fx) + values[y1 * MODEL.width + x1] * fx) * fy;
      const index = y * raster.width + x;
      mask[index] = Math.max(0, Math.min(1, value)) * raster.data[index * 4 + 3];
    }
  }
  return mask;
}
function originalMask(raster) {
  validateRaster(raster);
  return Uint8ClampedArray.from({ length: raster.width * raster.height }, (_, i) => raster.data[i * 4 + 3]);
}
function composite(raster, mask, background = '') {
  validateRaster(raster);
  if (!mask || mask.length !== raster.width * raster.height) throw new Error('抠图蒙版与图片不匹配');
  if (background && !/^#[0-9a-f]{6}$/i.test(background)) throw new Error('底色无效');
  const value = background ? parseInt(background.slice(1), 16) : 0;
  const rgb = [value >> 16, (value >> 8) & 255, value & 255];
  const output = new Uint8ClampedArray(raster.data.length);
  for (let i = 0; i < mask.length; i++) {
    const alpha = Math.min(raster.data[i * 4 + 3], mask[i]);
    for (let c = 0; c < 3; c++) output[i * 4 + c] = background
      ? raster.data[i * 4 + c] * alpha / 255 + rgb[c] * (1 - alpha / 255) : raster.data[i * 4 + c];
    output[i * 4 + 3] = background ? 255 : alpha;
  }
  return output;
}

class MaskEditor {
  constructor(raster, mask) {
    validateRaster(raster);
    if (!mask || mask.length !== raster.width * raster.height) throw new Error('抠图蒙版与图片不匹配');
    this.raster = raster; this.mask = new Uint8ClampedArray(mask);
    this.undoStack = []; this.redoStack = []; this.before = null;
  }
  brush(x, y, radius, restore) {
    if (![x, y, radius].every(Number.isFinite) || radius <= 0) return;
    const { width, height, data } = this.raster;
    const left = Math.max(0, Math.floor(x - radius)); const right = Math.min(width - 1, Math.ceil(x + radius));
    const top = Math.max(0, Math.floor(y - radius)); const bottom = Math.min(height - 1, Math.ceil(y + radius));
    for (let row = top; row <= bottom; row++) for (let col = left; col <= right; col++) {
      const distance = Math.hypot(col + 0.5 - x, row + 0.5 - y);
      if (distance > radius) continue;
      const index = row * width + col; const value = restore ? data[index * 4 + 3] : 0;
      const strength = Math.min(1, (radius - distance) / Math.max(1, radius * 0.2));
      const after = Math.round(this.mask[index] * (1 - strength) + value * strength);
      if (this.mask[index] === after) continue;
      if (!this.before) this.before = this.mask.slice();
      this.mask[index] = after;
    }
  }
  commit() {
    if (!this.before) return false;
    this.undoStack.push(this.before); this.before = null; this.redoStack = [];
    if (this.undoStack.length > 8) this.undoStack.shift();
    return true;
  }
  undo() {
    this.commit(); const mask = this.undoStack.pop(); if (!mask) return false;
    this.redoStack.push(this.mask); this.mask = mask; return true;
  }
  redo() {
    const mask = this.redoStack.pop(); if (!mask) return false;
    this.undoStack.push(this.mask); this.mask = mask; return true;
  }
}
module.exports = { MODEL, MAX_EDGE, prepareInput, readAlpha, resizeMask, originalMask, composite, MaskEditor, validateRaster };
