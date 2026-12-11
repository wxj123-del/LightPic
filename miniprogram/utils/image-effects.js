const DEFAULTS = { brightness: 0, contrast: 0, saturation: 0, warmth: 0, filter: 'original', autoEnhance: false,
  redactMode: 'pixelate', borderPadding: 8, borderRatio: 'original', roundShape: 'rounded', roundRadius: 20, specWidth: 295, specHeight: 413 };
const RATIOS = { original: 0, square: 1, portrait: 3 / 4, landscape: 4 / 3, story: 9 / 16, wide: 16 / 9 };
const TOOLS = ['adjust', 'redact', 'border', 'round', 'photo'];
const FILTERS = [
  { id: 'original', name: '原色' }, { id: 'grayscale', name: '黑白' },
  { id: 'sepia', name: '怀旧' }, { id: 'invert', name: '反色' },
  { id: 'warm', name: '暖阳', brightness: 3, contrast: 3, saturation: 9, warmth: 32 },
  { id: 'cool', name: '清冷', brightness: 2, contrast: 7, saturation: -10, warmth: -32 },
  { id: 'soft', name: '柔雾', brightness: 5, contrast: -12, saturation: -18, warmth: 6 },
  { id: 'vivid', name: '鲜明', contrast: 12, saturation: 24 },
];
const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function number(value, name, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name}须在 ${min} 至 ${max} 之间`);
  return n;
}
function validate(options) {
  if (!TOOLS.includes(options.tool)) return options;
  if (options.tool === 'adjust') {
    for (const key of ['brightness','contrast','saturation','warmth']) options[key] = number(options[key], '调色参数', -100, 100);
    if (!FILTERS.some(filter => filter.id === options.filter)) throw new Error('滤镜无效');
    if (typeof options.autoEnhance !== 'boolean') throw new Error('自动修图设置无效');
  }
  if (options.tool === 'redact') {
    if (!['pixelate','solid','repair'].includes(options.redactMode) || !/^#[0-9a-f]{6}$/i.test(options.color)) throw new Error('局部处理方式或颜色无效');
    options.pixelSize = number(options.pixelSize, '像素块大小', 4, 96);
    if (options.rotation || options.flipX || options.flipY) throw new Error('请先完成旋转或翻转，再进行局部打码');
    if (!options.crop) throw new Error('请框选需要遮盖的区域');
  }
  if (options.tool === 'border') {
    options.borderPadding = number(options.borderPadding, '留白比例', 0, 40);
    if (!Object.prototype.hasOwnProperty.call(RATIOS,options.borderRatio)) throw new Error('画布比例无效');
  }
  if (options.tool === 'round') {
    options.roundRadius = number(options.roundRadius, '圆角程度', 0, 50);
    if (!['rounded','circle'].includes(options.roundShape)) throw new Error('裁切形状无效');
  }
  if (options.tool === 'photo') {
    for (const key of ['specWidth','specHeight']) options[key] = Math.round(number(options[key], '照片尺寸', 1, 4096));
  }
  return options;
}
function borderPlan(width, height, options) {
  const padding = Math.min(width,height) * options.borderPadding / 100;
  let w = width + padding * 2, h = height + padding * 2;
  const ratio = RATIOS[options.borderRatio];
  if (ratio) { if (w / h > ratio) h = w / ratio; else w = h * ratio; }
  return { width: w, height: h, imageWidth: width, imageHeight: height };
}
function autoSettings(data) {
  const histogram = new Uint32Array(256);
  const step = Math.max(1, Math.floor(data.length / (4 * 16000)));
  let count = 0, total = 0, chroma = 0;
  for (let i = 0; i < data.length; i += step * 4) {
    if (data[i + 3] < 128) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const luma = Math.round(r * .2126 + g * .7152 + b * .0722);
    histogram[luma]++;
    count++;
    total += luma;
    chroma += Math.max(r, g, b) - Math.min(r, g, b);
  }
  if (!count) return { brightness: 0, contrast: 0, saturation: 0 };
  const quantile = fraction => {
    const target = Math.ceil(count * fraction);
    let cumulative = 0;
    for (let i = 0; i < histogram.length; i++) {
      cumulative += histogram[i];
      if (cumulative >= target) return i;
    }
    return 255;
  };
  const mean = total / count, low = quantile(.05), high = quantile(.95);
  // Limit corrections so bright backgrounds and intentional dark areas retain detail.
  return {
    brightness: mean < 8 || mean > 247 ? 0 : clamp((120 - mean) * .14, -8, 16),
    contrast: high - low < 14 ? 0 : clamp((174 - (high - low)) * .09, -6, 12),
    saturation: chroma / count < 3 ? 0 : clamp((55 - chroma / count) * .2, 0, 9),
  };
}

function adjustPixels(data, options) {
  const filter = FILTERS.find(item => item.id === options.filter) || FILTERS[0];
  const auto = options.autoEnhance ? autoSettings(data) : {};
  const value = key => clamp(options[key] + (filter[key] || 0) + (auto[key] || 0), -100, 100);
  const c = value('contrast') * 2.55, contrast = 259 * (c + 255) / (255 * (259 - c));
  const brightness = value('brightness') * 2.55, saturation = 1 + value('saturation') / 100, warmth = value('warmth') * .3;
  for (let i = 0; i < data.length; i += 4) {
    let r = data[i], g = data[i + 1], b = data[i + 2];
    if (options.filter === 'grayscale') r = g = b = r * .2126 + g * .7152 + b * .0722;
    else if (options.filter === 'sepia') [r,g,b] = [r*.393+g*.769+b*.189, r*.349+g*.686+b*.168, r*.272+g*.534+b*.131];
    else if (options.filter === 'invert') [r,g,b] = [255-r,255-g,255-b];
    const gray = r * .2126 + g * .7152 + b * .0722;
    data[i] = Math.max(0,Math.min(255,Math.round(contrast * (gray+(r-gray)*saturation-128)+128+brightness+warmth)));
    data[i+1] = Math.max(0,Math.min(255,Math.round(contrast * (gray+(g-gray)*saturation-128)+128+brightness)));
    data[i+2] = Math.max(0,Math.min(255,Math.round(contrast * (gray+(b-gray)*saturation-128)+128+brightness-warmth)));
  }
}

function repairRegion(context, x, y, width, height, canvasWidth, canvasHeight) {
  const left = x > 0, right = x + width < canvasWidth;
  const top = y > 0, bottom = y + height < canvasHeight;
  if (!(left || right || top || bottom)) throw new Error('请缩小去水印选区，保留周围背景');
  const marginX = left ? 1 : 0, marginY = top ? 1 : 0;
  const stride = width + marginX + (right ? 1 : 0);
  const border = context.getImageData(x - marginX, y - marginY, stride, height + marginY + (bottom ? 1 : 0)).data;
  const output = context.createImageData(width, height);
  const index = (col, row) => (row * stride + col) * 4;
  const vertical = (top || bottom) ? 1 / (top && bottom ? height : height * 2) : 0;
  const horizontal = (left || right) ? 1 / (left && right ? width : width * 2) : 0;
  for (let row = 0; row < height; row++) {
    const edgeY = row + marginY;
    const l = index(left ? 0 : stride - 1, edgeY), r = index(right ? stride - 1 : 0, edgeY);
    const fractionY = (row + 1) / (height + 1);
    for (let col = 0; col < width; col++) {
      const edgeX = col + marginX;
      const t = index(edgeX, top ? 0 : height + marginY), b = index(edgeX, bottom ? height + marginY : 0);
      const fractionX = (col + 1) / (width + 1);
      const offset = (row * width + col) * 4;
      for (let channel = 0; channel < 4; channel++) {
        const across = horizontal ? border[l + channel] * (1 - fractionX) + border[r + channel] * fractionX : 0;
        const down = vertical ? border[t + channel] * (1 - fractionY) + border[b + channel] * fractionY : 0;
        output.data[offset + channel] = (across * horizontal + down * vertical) / (horizontal + vertical);
      }
    }
  }
  context.putImageData(output, x, y);
}
function mosaic(data, width, height, block) {
  for (let y = 0; y < height; y += block) for (let x = 0; x < width; x += block) {
    const endX = Math.min(width,x+block), endY = Math.min(height,y+block), sum = [0,0,0,0];
    let count = 0;
    for (let yy = y; yy < endY; yy++) for (let xx = x; xx < endX; xx++) {
      const p = (yy*width+xx)*4; for (let c = 0; c < 4; c++) sum[c] += data[p+c]; count++;
    }
    const color = sum.map((value) => Math.round(value/count));
    for (let yy = y; yy < endY; yy++) for (let xx = x; xx < endX; xx++) data.set(color,(yy*width+xx)*4);
  }
}
function clipRound(context, width, height, options) {
  context.beginPath();
  if (options.roundShape === 'circle') context.arc(width/2,height/2,Math.min(width,height)/2,0,Math.PI*2);
  else {
    const r = Math.min(width,height) * options.roundRadius / 100;
    context.moveTo(r,0); context.lineTo(width-r,0); context.quadraticCurveTo(width,0,width,r);
    context.lineTo(width,height-r); context.quadraticCurveTo(width,height,width-r,height);
    context.lineTo(r,height); context.quadraticCurveTo(0,height,0,height-r);
    context.lineTo(0,r); context.quadraticCurveTo(0,0,r,0);
  }
  context.closePath(); context.clip();
}
module.exports = { DEFAULTS, TOOLS, RATIOS, FILTERS, validate, borderPlan, adjustPixels, repairRegion, mosaic, clipRound };
