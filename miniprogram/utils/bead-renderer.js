const { COLORS, PALETTES } = require('../data/bead-palette');
const { inventory, validatePattern } = require('./bead-pattern');

function ink(rgb) {
  const c = rgb.map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return c[0] * 0.2126 + c[1] * 0.7152 + c[2] * 0.0722 > 0.179 ? '#111111' : '#ffffff';
}
const INKS = COLORS.map((color) => ink(color.rgb));

function drawGrid(ctx, pattern, options = {}) {
  const { x = 32, y = 32, cell = 24, startX = 0, startY = 0,
    width = pattern.width, height = pattern.height, codes = true, highlight = -1, axes = true } = options;
  ctx.save(); ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.font = `${Math.max(8, Math.floor(cell * 0.34))}px sans-serif`;
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const id = pattern.cells[(row + startY) * pattern.width + col + startX];
      const px = x + col * cell; const py = y + row * cell;
      ctx.fillStyle = id < 0 ? '#ffffff' : COLORS[id].hex;
      ctx.fillRect(px, py, cell, cell);
      if (highlight >= 0 && id !== highlight) {
        ctx.fillStyle = 'rgba(255,255,255,0.88)'; ctx.fillRect(px, py, cell, cell);
      }
      if (codes && cell >= 18 && id >= 0 && (highlight < 0 || id === highlight)) {
        ctx.fillStyle = INKS[id]; ctx.fillText(COLORS[id].code, px + cell / 2, py + cell / 2, cell - 2);
      }
      if (id < 0 && cell >= 18) { ctx.fillStyle = '#c7ceca'; ctx.fillRect(px + cell / 2 - 0.6, py + cell / 2 - 0.6, 1.2, 1.2); }
    }
  }
  if (cell >= 5) {
    for (let col = 0; col <= width; col++) {
      const major = (col + startX) % 10 === 0; const medium = (col + startX) % 5 === 0;
      ctx.strokeStyle = major ? '#5d6862' : '#97a09a'; ctx.lineWidth = major ? 1.4 : medium ? 0.8 : 0.35;
      ctx.beginPath(); ctx.moveTo(x + col * cell, y); ctx.lineTo(x + col * cell, y + height * cell); ctx.stroke();
    }
    for (let row = 0; row <= height; row++) {
      const major = (row + startY) % 10 === 0; const medium = (row + startY) % 5 === 0;
      ctx.strokeStyle = major ? '#5d6862' : '#97a09a'; ctx.lineWidth = major ? 1.4 : medium ? 0.8 : 0.35;
      ctx.beginPath(); ctx.moveTo(x, y + row * cell); ctx.lineTo(x + width * cell, y + row * cell); ctx.stroke();
    }
  }
  if (axes) {
    ctx.fillStyle = '#54635b'; ctx.font = `${Math.max(9, Math.min(12, cell * 0.36))}px sans-serif`;
    for (let col = 0; col < width; col++) {
      const value = startX + col + 1;
      if (cell < 18 && value !== 1 && value % 10) continue;
      ctx.fillText(String(value), x + (col + 0.5) * cell, y - 12);
      ctx.fillText(String(value), x + (col + 0.5) * cell, y + height * cell + 12);
    }
    for (let row = 0; row < height; row++) {
      const value = startY + row + 1;
      if (cell < 18 && value !== 1 && value % 10) continue;
      ctx.fillText(String(value), x - 19, y + (row + 0.5) * cell);
      ctx.fillText(String(value), x + width * cell + 19, y + (row + 0.5) * cell);
    }
  }
  ctx.restore();
}

function chartSheet(pattern, tile = {}) {
  const gridWidth = tile.gridWidth || pattern.width; const gridHeight = tile.gridHeight || pattern.height;
  let cell = tile.kind === 'tile' ? 40 : 32;
  while ((gridWidth * cell + 128 > 4096 || gridHeight * cell + 224 > 4096 ||
    (gridWidth * cell + 128) * (gridHeight * cell + 224) > 12000000) && cell > 1) cell--;
  return Object.assign({ kind: 'chart', label: '完整图纸', startX: 0, startY: 0 }, tile, {
    gridWidth, gridHeight, cell, width: Math.max(640, gridWidth * cell + 128), height: gridHeight * cell + 224,
  });
}
function exportSheets(pattern, tiled) {
  validatePattern(pattern);
  const sheets = [chartSheet(pattern)];
  if (tiled && (pattern.width > 40 || pattern.height > 40)) {
    let index = 0;
    for (let y = 0; y < pattern.height; y += 40) {
      for (let x = 0; x < pattern.width; x += 40) {
        index++;
        sheets.push(chartSheet(pattern, { kind: 'tile', label: `分块图纸 ${index}`, startX: x, startY: y,
          gridWidth: Math.min(40, pattern.width - x), gridHeight: Math.min(40, pattern.height - y) }));
      }
    }
  }
  const items = inventory(pattern);
  for (let index = 0; index < Math.max(1, items.length); index += 100) {
    const colors = items.slice(index, index + 100);
    sheets.push({ kind: 'materials', label: items.length > 100 ? `用豆清单 ${Math.floor(index / 100) + 1}` : '用豆清单',
      items: colors, width: 1080, height: 224 + Math.max(1, Math.ceil(colors.length / 4)) * 64 });
  }
  return sheets;
}

function drawSheet(ctx, pattern, sheet) {
  const items = inventory(pattern); const total = items.reduce((sum, item) => sum + item.count, 0);
  const palette = PALETTES.find((item) => item.id === pattern.palette);
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, sheet.width, sheet.height);
  ctx.textBaseline = 'middle'; ctx.textAlign = 'left';
  ctx.fillStyle = '#202522'; ctx.font = 'bold 26px sans-serif'; ctx.fillText('LightPic Tool', 32, 34);
  ctx.font = '18px sans-serif'; ctx.fillText(sheet.label, 32, 67);
  ctx.font = '15px sans-serif'; ctx.fillStyle = '#53655a';
  ctx.fillText(`${palette.name}  |  ${pattern.width} x ${pattern.height}  |  ${items.length} 色  |  ${total} 颗`, 32, 96, sheet.width - 64);
  if (sheet.kind === 'materials') {
    sheet.items.forEach((item, index) => {
      const x = 32 + (index % 4) * 254; const y = 142 + Math.floor(index / 4) * 64;
      ctx.fillStyle = item.hex; ctx.fillRect(x, y, 42, 42);
      ctx.strokeStyle = '#d1d8d3'; ctx.lineWidth = 1; ctx.strokeRect(x, y, 42, 42);
      ctx.fillStyle = '#202522'; ctx.font = 'bold 19px sans-serif'; ctx.fillText(item.code, x + 54, y + 11);
      ctx.font = '16px sans-serif'; ctx.fillStyle = '#53655a'; ctx.fillText(`${item.count} 颗`, x + 54, y + 34);
    });
  } else {
    drawGrid(ctx, pattern, { x: (sheet.width - sheet.gridWidth * sheet.cell) / 2, y: 140, cell: sheet.cell,
      startX: sheet.startX, startY: sheet.startY, width: sheet.gridWidth, height: sheet.gridHeight });
    ctx.fillStyle = '#53655a'; ctx.font = '14px sans-serif';
    ctx.fillText(`列 ${sheet.startX + 1}-${sheet.startX + sheet.gridWidth} / 行 ${sheet.startY + 1}-${sheet.startY + sheet.gridHeight}`, 32, sheet.height - 47);
  }
  ctx.fillStyle = '#68786d'; ctx.font = '13px sans-serif';
  ctx.fillText('色卡为社区参考值，购豆请核对实物色卡。空格不计豆数。', 32, sheet.height - 22, sheet.width - 64);
}

module.exports = { ink, drawGrid, exportSheets, drawSheet };
