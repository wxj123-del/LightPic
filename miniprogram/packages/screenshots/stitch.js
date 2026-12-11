const { fitDimensions } = require('../../utils/geometry');
const engine = require('../../utils/image-engine');
const { active } = require('../../utils/tool-session');

const samples = 48;
async function signatures(canvas, images, signal) {
  const scale = Math.min(256, ...images.map(image => 900 * image.width / image.height));
  const result = [];
  for (const image of images) {
    const bitmap = await engine.loadImage(canvas, image.path, signal);
    active(signal);
    const height = Math.max(1, Math.round(image.height * scale / image.width));
    canvas.width = samples; canvas.height = height;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, samples, height);
    ctx.drawImage(bitmap, 0, 0, samples, height);
    const pixels = ctx.getImageData(0, 0, samples, height).data;
    const rows = new Uint8Array(height * samples);
    for (let i = 0; i < rows.length; i++) rows[i] = (pixels[i * 4] + 2 * pixels[i * 4 + 1] + pixels[i * 4 + 2]) / 4;
    result.push({ rows, height, original: image.height });
  }
  return result;
}

function distance(a, rowA, b, rowB) {
  let sum = 0;
  for (let x = 0; x < samples; x++) sum += Math.abs(a.rows[rowA * samples + x] - b.rows[rowB * samples + x]);
  return sum / samples;
}

function detectJoin(a, b) {
  const minHeight = Math.min(a.height, b.height);
  const unchanged = { bottom: 0, top: 0, matched: false };
  if (minHeight < 18) return unchanged;
  // Fixed title bars and keyboards remain at opposite ends of the scrolling content.
  let head = 0, foot = 0;
  const barLimit = Math.floor(minHeight / 5);
  while (head < barLimit && distance(a, head, b, head) < 2) head++;
  while (foot < barLimit && distance(a, a.height - 1 - foot, b, b.height - 1 - foot) < 2) foot++;
  const candidates = [];
  const minOverlap = Math.max(10, Math.floor(minHeight * 0.045));
  for (let overlap = minOverlap; overlap <= minHeight - head - foot; overlap++) {
    const start = a.height - foot - overlap;
    let total = 0, texture = 0, count = 0;
    const step = Math.max(1, Math.floor(overlap / 36));
    for (let y = 1; y < overlap; y += step) {
      const detail = distance(b, head + y, b, head + y - 1);
      if (detail < 1.8) continue;
      texture += detail;
      total += distance(a, start + y, b, head + y);
      count++;
    }
    if (count >= 4 && texture / count >= 3) candidates.push({ overlap, score: total / count });
  }
  candidates.sort((left, right) => left.score - right.score);
  const best = candidates[0];
  if (!best || best.score > 6) return unchanged;
  const alternative = candidates.find(item => Math.abs(item.overlap - best.overlap) > 2);
  if (alternative && alternative.score < best.score * 1.5 + 1.3) return unchanged;
  const top = Math.round((head + best.overlap) * b.original / b.height);
  if (top >= b.original) return unchanged;
  return { bottom: Math.round(foot * a.original / a.height), top, matched: true };
}

function plan(images, joins) {
  if (images.length < 2 || images.length > 9 || joins.length !== images.length - 1) throw new Error('请选择 2 至 9 张截图');
  const naturalWidth = Math.min(...images.map(image => image.width));
  let naturalHeight = 0;
  const strips = images.map((image, i) => {
    const top = i ? joins[i - 1].top : 0, bottom = i < joins.length ? joins[i].bottom : 0;
    if (![top, bottom].every(v => Number.isInteger(v) && v >= 0) || top + bottom >= image.height)
      throw new Error('第 ' + (i + 1) + ' 张截图裁切过多，请减少接缝裁切量');
    const span = image.height - top - bottom;
    naturalHeight += span * naturalWidth / image.width;
    return { top, span, end: naturalHeight };
  });
  const size = fitDimensions(naturalWidth, naturalHeight);
  let y = 0;
  for (const strip of strips) {
    const end = Math.round(strip.end * size.height / naturalHeight);
    strip.y = y; strip.height = end - y; y = end;
    if (!strip.height) throw new Error('保留区域过小，请减少裁切量');
  }
  return { ...size, strips };
}

async function draw(ctx, canvas, images, layout, signal) {
  for (const [i, strip] of layout.strips.entries()) {
    const image = images[i], bitmap = await engine.loadImage(canvas, image.path, signal);
    active(signal);
    ctx.imageSmoothingEnabled = image.width !== layout.width || strip.span !== strip.height;
    ctx.drawImage(bitmap, 0, strip.top, image.width, strip.span, 0, strip.y, layout.width, strip.height);
  }
}
module.exports = { signatures, detectJoin, plan, draw };
