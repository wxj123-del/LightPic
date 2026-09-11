const fs = require('node:fs');
const path = require('node:path');
const source = path.dirname(require.resolve('lucide-static/package.json'));
const tools = { compress: 'minimize-2', crop: 'crop', resize: 'scaling', watermark: 'stamp', grid: 'grid-3x3', collage: 'panels-top-left', convert: 'file-image', pixelate: 'blocks', batch: 'list-checks', variants: 'gallery-horizontal-end', beads: 'grid-2x2', portrait: 'scan-face' };
const ui = ['arrow-right', 'arrow-left', 'clock', 'image', 'plus', 'trash', 'download', 'chevron-left', 'chevron-down', 'x', 'rotate-cw', 'rotate-ccw', 'flip-horizontal', 'flip-vertical', 'sliders-horizontal', 'circle-alert', 'sparkles', 'save', 'copy', 'pencil', 'share-2', 'hand', 'eraser', 'pipette', 'scan', 'undo-2', 'redo-2', 'minus', 'maximize', 'replace', 'paintbrush'];
function writeIcon(group, name, icon, color) {
  const svg = fs.readFileSync(path.join(source, 'icons', `${icon}.svg`), 'utf8').replaceAll('currentColor', color);
  fs.writeFileSync(path.join(__dirname, '..', 'miniprogram', 'images', group, `${name}.svg`), svg);
}
for (const [name, icon] of Object.entries(tools)) writeIcon('tools', name, icon, '#137d68');
for (const name of ui) writeIcon('ui', name, name, '#53655a');
for (const name of ['plus', 'download', 'sparkles']) writeIcon('ui', `${name}-white`, name, '#ffffff');
