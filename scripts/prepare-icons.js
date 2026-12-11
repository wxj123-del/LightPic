const fs = require('node:fs');
const path = require('node:path');
const source = path.dirname(require.resolve('lucide-static/package.json'));
const tools = { compress: 'minimize-2', crop: 'crop', resize: 'scaling', watermark: 'stamp', grid: 'grid-3x3', collage: 'panels-top-left', convert: 'file-image', pixelate: 'blocks', batch: 'list-checks', variants: 'gallery-horizontal-end', beads: 'grid-2x2', portrait: 'scan-face', motion: 'clapperboard', adjust:'sliders-horizontal',redact:'rectangle-ellipsis',border:'frame',round:'radius',photo:'contact',inspect:'pipette',qrcode:'qr-code',pdf:'file-text' };
const ui = ['arrow-right', 'arrow-left', 'clock', 'image', 'plus', 'trash', 'download', 'chevron-left', 'chevron-right', 'chevron-down', 'x', 'rotate-cw', 'rotate-ccw', 'flip-horizontal', 'flip-vertical', 'sliders-horizontal', 'circle-alert', 'sparkles', 'save', 'copy', 'pencil', 'share-2', 'hand', 'eraser', 'pipette', 'scan', 'undo-2', 'redo-2', 'minus', 'maximize', 'replace', 'paintbrush', 'search', 'aperture','ellipsis'];
Object.assign(tools, { annotate: 'square-pen', stitch: 'panels-top-left', idprint: 'printer', repair: 'eraser' });
ui.push('arrow-up-right', 'square', 'type', 'list-ordered', 'rectangle-ellipsis', 'arrow-up', 'arrow-down');
function writeIcon(group, name, icon, color) {
  const svg = fs.readFileSync(path.join(source, 'icons', `${icon}.svg`), 'utf8').replaceAll('currentColor', color).replace('stroke-width="2"', 'stroke-width="1.75"');
  fs.writeFileSync(path.join(__dirname, '..', 'miniprogram', 'images', group, `${name}.svg`), svg);
}
for (const [name, icon] of Object.entries(tools)) writeIcon('tools', name, icon, '#252528');
for (const name of ui) writeIcon('ui', name, name, '#626269');
for (const name of ['plus', 'download', 'sparkles']) writeIcon('ui', `${name}-white`, name, '#ffffff');
