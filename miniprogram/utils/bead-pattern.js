const quantize = require('../vendor/quantize');
const { COLORS, getPalette } = require('../data/bead-palette');

const MAX_SIDE = 160;
const DEFAULTS = { width: 64, height: 64, keepRatio: true, palette: 'mard221', maxColors: 24, merge: 0, removeWhite: false };

function integer(value, min, max, label) {
  if (!Number.isInteger(Number(value)) || value === '' || Number(value) < min || Number(value) > max) {
    throw new Error(`${label}须为 ${min} 至 ${max} 的整数`);
  }
  return Number(value);
}
function settings(input = {}) {
  const value = Object.assign({}, DEFAULTS, input);
  value.width = integer(value.width, 1, MAX_SIDE, '列数');
  value.height = integer(value.height, 1, MAX_SIDE, '行数');
  value.maxColors = integer(value.maxColors, 2, 64, '颜色上限');
  value.merge = integer(value.merge, 0, 80, '合并强度');
  getPalette(value.palette);
  value.keepRatio = !!value.keepRatio; value.removeWhite = !!value.removeWhite;
  return value;
}
function fitGrid(width, height, anchor, value) {
  const ratio = width / height;
  let cols = anchor === 'height' ? value * ratio : value;
  let rows = anchor === 'height' ? value : value / ratio;
  const scale = Math.min(1, MAX_SIDE / Math.max(cols, rows));
  return { width: Math.max(1, Math.round(cols * scale)), height: Math.max(1, Math.round(rows * scale)) };
}

// Redmean distance, also used by the source palette project; weights green and luminance.
function distance(a, b) {
  const mean = (a[0] + b[0]) / 2;
  return (2 + mean / 256) * (a[0] - b[0]) ** 2 + 4 * (a[1] - b[1]) ** 2 +
    (2 + (255 - mean) / 256) * (a[2] - b[2]) ** 2;
}
function nearest(rgb, candidates) {
  let best = candidates[0]; let score = Infinity;
  for (const color of candidates) {
    const next = distance(rgb, color.rgb);
    if (next < score) { best = color; score = next; }
  }
  return best.id;
}

function removeWhiteBorder(pixels, width, height) {
  const queue = []; const seen = new Uint8Array(pixels.length);
  const visit = (index) => {
    if (seen[index]) return;
    seen[index] = 1;
    const rgb = pixels[index];
    if (rgb && Math.min(...rgb) < 245) return;
    pixels[index] = null; queue.push(index);
  };
  for (let x = 0; x < width; x++) { visit(x); visit((height - 1) * width + x); }
  for (let y = 0; y < height; y++) { visit(y * width); visit(y * width + width - 1); }
  for (let i = 0; i < queue.length; i++) {
    const at = queue[i]; const x = at % width; const y = Math.floor(at / width);
    if (x > 0) visit(at - 1); if (x + 1 < width) visit(at + 1);
    if (y > 0) visit(at - width); if (y + 1 < height) visit(at + width);
  }
}

function createPattern(rgba, input) {
  const config = settings(input); const { width, height } = config;
  if (!rgba || rgba.length !== width * height * 4) throw new Error('图片采样尺寸不匹配');
  const pixels = [];
  for (let i = 0; i < rgba.length; i += 4) {
    const alpha = rgba[i + 3] / 255;
    pixels.push(alpha < 0.5 ? null : [0, 1, 2].map((channel) => Math.round(rgba[i + channel] * alpha + 255 * (1 - alpha))));
  }
  if (config.removeWhite) removeWhiteBorder(pixels, width, height);
  const opaque = pixels.filter(Boolean);
  const palette = getPalette(config.palette);
  const cache = new Map(); const counts = new Map();
  for (const rgb of opaque) {
    const key = rgb.join(',');
    if (!cache.has(key)) cache.set(key, nearest(rgb, palette));
    const id = cache.get(key); counts.set(id, (counts.get(id) || 0) + 1);
  }
  let candidates = Array.from(counts.keys()).map((id) => COLORS[id]);
  if (candidates.length > config.maxColors) {
    const map = quantize(opaque, config.maxColors);
    candidates = Array.from(new Set(map.palette().map((rgb) => nearest(rgb, palette)))).map((id) => COLORS[id]);
    // MMCQ 1.0.2 can return three buckets for a two-color request.
    while (candidates.length > config.maxColors) {
      let pair = [0, 1]; let closest = Infinity;
      for (let a = 0; a < candidates.length; a++) for (let b = a + 1; b < candidates.length; b++) {
        const score = distance(candidates[a].rgb, candidates[b].rgb);
        if (score < closest) { closest = score; pair = [a, b]; }
      }
      const [a, b] = pair;
      const remove = (counts.get(candidates[a].id) || 0) < (counts.get(candidates[b].id) || 0) ? a : b;
      candidates.splice(remove, 1);
    }
  }
  if (config.merge > 0) {
    candidates.sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0) || a.id - b.id);
    const merged = [];
    for (const color of candidates) {
      if (!merged.some((item) => distance(color.rgb, item.rgb) <= config.merge ** 2)) merged.push(color);
    }
    candidates = merged;
  }
  cache.clear();
  const cells = pixels.map((rgb) => {
    if (!rgb) return -1;
    const key = rgb.join(',');
    if (!cache.has(key)) cache.set(key, nearest(rgb, candidates));
    return cache.get(key);
  });
  return { width, height, palette: config.palette, cells };
}

function validatePattern(pattern) {
  if (!pattern) throw new Error('图纸无效');
  integer(pattern.width, 1, MAX_SIDE, '列数'); integer(pattern.height, 1, MAX_SIDE, '行数');
  const palette = getPalette(pattern.palette);
  if (!Array.isArray(pattern.cells) || pattern.cells.length !== pattern.width * pattern.height ||
    pattern.cells.some((id) => !Number.isInteger(id) || id < -1 || id >= palette.length)) throw new Error('图纸数据损坏');
  return pattern;
}
function inventory(pattern) {
  const counts = new Map();
  for (const id of pattern.cells) if (id !== -1) counts.set(id, (counts.get(id) || 0) + 1);
  return Array.from(counts, ([id, count]) => Object.assign({}, COLORS[id], { count }))
    .sort((a, b) => b.count - a.count || a.id - b.id);
}

class BeadEditor {
  constructor(pattern) {
    validatePattern(pattern);
    this.pattern = Object.assign({}, pattern, { cells: pattern.cells.slice() });
    this.undoStack = []; this.redoStack = []; this.stroke = null;
  }
  begin() { if (!this.stroke) this.stroke = new Map(); }
  paint(index, id) {
    if (!Number.isInteger(index) || index < 0 || index >= this.pattern.cells.length ||
      !Number.isInteger(id) || id < -1 || id >= getPalette(this.pattern.palette).length) return false;
    if (this.pattern.cells[index] === id) return false;
    this.begin();
    if (!this.stroke.has(index)) this.stroke.set(index, this.pattern.cells[index]);
    this.pattern.cells[index] = id;
    return true;
  }
  commit() {
    if (!this.stroke) return false;
    const patch = Array.from(this.stroke, ([at, before]) => ({ at, before, after: this.pattern.cells[at] })).filter((v) => v.before !== v.after);
    this.stroke = null;
    if (!patch.length) return false;
    this.undoStack.push(patch); if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack = []; return true;
  }
  replace(from, to) {
    this.begin();
    this.pattern.cells.forEach((id, index) => { if (id === from) this.paint(index, to); });
    return this.commit();
  }
  undo() {
    this.commit(); const patch = this.undoStack.pop(); if (!patch) return false;
    patch.forEach(({ at, before }) => { this.pattern.cells[at] = before; }); this.redoStack.push(patch); return true;
  }
  redo() {
    const patch = this.redoStack.pop(); if (!patch) return false;
    patch.forEach(({ at, after }) => { this.pattern.cells[at] = after; }); this.undoStack.push(patch); return true;
  }
}

module.exports = { MAX_SIDE, DEFAULTS, settings, fitGrid, createPattern, validatePattern, inventory, BeadEditor, distance, nearest };
