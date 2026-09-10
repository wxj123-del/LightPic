const MAX_EDGE = 4096;
const MAX_PIXELS = 12000000;

function positiveNumber(value, name) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error(`${name || '尺寸'}必须是大于 0 的数字`);
  }
  return number;
}

function fitDimensions(width, height, limits) {
  const w = positiveNumber(width, '宽度');
  const h = positiveNumber(height, '高度');
  const maxEdge = (limits && limits.maxEdge) || MAX_EDGE;
  const maxPixels = (limits && limits.maxPixels) || MAX_PIXELS;
  const scale = Math.min(1, maxEdge / w, maxEdge / h, Math.sqrt(maxPixels / (w * h)));
  return {
    width: Math.max(1, Math.floor(w * scale)),
    height: Math.max(1, Math.floor(h * scale)),
    limited: scale < 1,
  };
}

function clampCrop(crop, width, height) {
  const w = Math.floor(positiveNumber(width, '图片宽度'));
  const h = Math.floor(positiveNumber(height, '图片高度'));
  if (!crop) return { x: 0, y: 0, width: w, height: h };
  const xValue = Number(crop.x);
  const yValue = Number(crop.y);
  if (!Number.isFinite(xValue) || !Number.isFinite(yValue)) throw new Error('裁剪坐标无效');
  const cropWidth = positiveNumber(crop.width, '裁剪宽度');
  const cropHeight = positiveNumber(crop.height, '裁剪高度');
  const x = Math.max(0, Math.min(w - 1, Math.floor(xValue)));
  const y = Math.max(0, Math.min(h - 1, Math.floor(yValue)));
  const right = Math.max(x + 1, Math.min(w, Math.ceil(xValue + cropWidth)));
  const bottom = Math.max(y + 1, Math.min(h, Math.ceil(yValue + cropHeight)));
  return { x, y, width: right - x, height: bottom - y };
}

function normalizedRotation(rotation) {
  const value = Number(rotation || 0);
  if (!Number.isFinite(value) || value % 90 !== 0) throw new Error('旋转角度必须为 90 度的倍数');
  return ((value % 360) + 360) % 360;
}

function rotatedDimensions(width, height, rotation) {
  return normalizedRotation(rotation) % 180
    ? { width: height, height: width }
    : { width, height };
}

function coverRect(sourceWidth, sourceHeight, targetWidth, targetHeight) {
  const sw = positiveNumber(sourceWidth, '图片宽度');
  const sh = positiveNumber(sourceHeight, '图片高度');
  const tw = positiveNumber(targetWidth, '目标宽度');
  const th = positiveNumber(targetHeight, '目标高度');
  const scale = Math.max(tw / sw, th / sh);
  const width = tw / scale;
  const height = th / scale;
  return { x: (sw - width) / 2, y: (sh - height) / 2, width, height };
}

function gridRects(width, height, rows, columns) {
  const w = Math.floor(positiveNumber(width, '图片宽度'));
  const h = Math.floor(positiveNumber(height, '图片高度'));
  const rowCount = positiveNumber(rows, '行数');
  const columnCount = positiveNumber(columns, '列数');
  if (!Number.isInteger(rowCount) || !Number.isInteger(columnCount) || rowCount > 9 || columnCount > 9) {
    throw new Error('切图行列数必须是 1 至 9 的整数');
  }
  if (w < columnCount || h < rowCount) throw new Error('图片像素不足以按指定行列切分');
  const rects = [];
  for (let row = 0; row < rowCount; row += 1) {
    for (let column = 0; column < columnCount; column += 1) {
      const x = Math.floor(column * w / columnCount);
      const y = Math.floor(row * h / rowCount);
      rects.push({
        x, y,
        width: Math.floor((column + 1) * w / columnCount) - x,
        height: Math.floor((row + 1) * h / rowCount) - y,
        row, column,
      });
    }
  }
  return rects;
}

function collagePlan(count, options) {
  if (!Number.isInteger(count) || count < 2 || count > 9) throw new Error('拼图需要 2 至 9 张图片');
  const layout = options.collageLayout;
  const columns = layout === 'horizontal' ? count : layout === 'vertical' ? 1 : Number(options.columns);
  if (!Number.isInteger(columns) || columns < 1 || columns > 9) throw new Error('拼图列数必须是 1 至 9 的整数');
  const rows = Math.ceil(count / columns);
  const cellSize = 600;
  const gap = Number(options.gap);
  if (!Number.isFinite(gap) || gap < 0 || gap > 100) throw new Error('拼图间距必须在 0 至 100 之间');
  const requestedWidth = positiveNumber(options.width, '拼图宽度');
  const naturalWidth = columns * cellSize + gap * (columns + 1);
  const naturalHeight = rows * cellSize + gap * (rows + 1);
  const dimensions = fitDimensions(requestedWidth, requestedWidth * naturalHeight / naturalWidth);
  const actualGap = Math.min(gap, Math.floor((dimensions.width - columns) / (columns + 1)), Math.floor((dimensions.height - rows) / (rows + 1)));
  if (actualGap < 0) throw new Error('拼图尺寸过小');
  const innerHeight = dimensions.height - actualGap * (rows + 1);
  const cells = [];
  for (let index = 0; index < count; index += 1) {
    const column = index % columns;
    const row = Math.floor(index / columns);
    const rowColumns = layout === 'grid' ? Math.min(columns, count - row * columns) : columns;
    const innerWidth = dimensions.width - actualGap * (rowColumns + 1);
    const startX = Math.floor(column * innerWidth / rowColumns);
    const startY = Math.floor(row * innerHeight / rows);
    cells.push({
      x: actualGap * (column + 1) + startX,
      y: actualGap * (row + 1) + startY,
      width: Math.floor((column + 1) * innerWidth / rowColumns) - startX,
      height: Math.floor((row + 1) * innerHeight / rows) - startY,
    });
  }
  return { width: dimensions.width, height: dimensions.height, limited: dimensions.limited, cells };
}

module.exports = { MAX_EDGE, MAX_PIXELS, positiveNumber, fitDimensions, clampCrop, normalizedRotation, rotatedDimensions, coverRect, gridRects, collagePlan };
