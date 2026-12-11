const { coverRect } = require('./geometry');

const specs = [
  { name: '一寸', width: 295, height: 413 },
  { name: '二寸', width: 413, height: 579 },
];
const sheet = { width: 1800, height: 1200 };
let sequence = 0;

// PNG pHYs: 11811 pixels/metre on each axis (300 dpi), followed by its CRC.
const densityChunk = Uint8Array.from([0,0,0,9,112,72,89,115,0,0,46,35,0,0,46,35,1,120,165,63,118]);
function withDensity(input) {
  const bytes = new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 45 || view.getUint32(0) !== 0x89504e47 || view.getUint32(12) !== 0x49484452) throw new Error('打印图片格式无效');
  const parts = [bytes.subarray(0, 8)];
  for (let offset = 8; offset < bytes.length;) {
    if (offset + 12 > bytes.length) throw new Error('打印图片不完整');
    const end = offset + 12 + view.getUint32(offset), type = view.getUint32(offset + 4);
    if (end > bytes.length) throw new Error('打印图片不完整');
    if (type !== 0x70485973) parts.push(bytes.subarray(offset, end));
    if (type === 0x49484452) parts.push(densityChunk);
    offset = end;
  }
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { output.set(part, offset); offset += part.length; }
  return output;
}
function printableFile(image) {
  const fs = wx.getFileSystemManager(), data = withDensity(fs.readFileSync(image.path));
  const path = wx.env.USER_DATA_PATH + '/lightpic-print-' + Date.now() + '-' + (++sequence) + '.png';
  try { fs.writeFileSync(path, data.buffer); }
  catch (error) { fs.unlink({ filePath: path, fail() {} }); throw error; }
  return { ...image, path, size: data.byteLength };
}

function crop(raster, spec, zoom, x, y) {
  const base = coverRect(raster.width, raster.height, spec.width, spec.height);
  const width = base.width * 100 / zoom, height = base.height * 100 / zoom;
  return { width, height, x: (raster.width - width) * x / 100, y: (raster.height - height) * y / 100 };
}
function cells(spec) {
  const gutter = 16, margin = 12;
  const columns = Math.floor((sheet.width - margin * 2 + gutter) / (spec.width + gutter));
  const rows = Math.floor((sheet.height - margin * 2 + gutter) / (spec.height + gutter));
  const startX = Math.floor((sheet.width - columns * spec.width - (columns - 1) * gutter) / 2);
  const startY = Math.floor((sheet.height - rows * spec.height - (rows - 1) * gutter) / 2);
  const positions = [];
  for (let row = 0; row < rows; row++) for (let col = 0; col < columns; col++)
    positions.push({ x: startX + col * (spec.width + gutter), y: startY + row * (spec.height + gutter) });
  return positions;
}
function draw(ctx, composite, rect, spec, print) {
  const size = print ? sheet : spec;
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size.width, size.height);
  const positions = print ? cells(spec) : [{ x: 0, y: 0 }];
  for (const { x, y } of positions) {
    ctx.drawImage(composite, rect.x, rect.y, rect.width, rect.height, x, y, spec.width, spec.height);
    if (!print) continue;
    ctx.fillStyle = '#797979';
    for (const dx of [0, spec.width]) for (const dy of [0, spec.height]) {
      ctx.fillRect(x + dx + (dx ? 2 : -7), y + dy, 5, 1);
      ctx.fillRect(x + dx, y + dy + (dy ? 2 : -7), 1, 5);
    }
  }
}
module.exports = { specs, sheet, cells, crop, draw, withDensity, printableFile };
