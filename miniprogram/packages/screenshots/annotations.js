const colors = ['#df3848', '#176bc4', '#147953', '#19191c', '#ffffff'];
const modes = [
  { id: 'arrow', name: '箭头', icon: 'arrow-up-right' },
  { id: 'box', name: '方框', icon: 'square' },
  { id: 'text', name: '文字', icon: 'type' },
  { id: 'number', name: '序号', icon: 'list-ordered' },
  { id: 'cover', name: '遮盖', icon: 'rectangle-ellipsis' },
];

function drawMarks(ctx, width, height, marks) {
  ctx.save();
  const unit = Math.max(0.5, Math.min(width, height) / 200);
  ctx.lineWidth = unit * 1.6;
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const mark of marks) {
    const x = mark.start.x * width, y = mark.start.y * height;
    const dx = (mark.end.x - mark.start.x) * width, dy = (mark.end.y - mark.start.y) * height;
    ctx.strokeStyle = ctx.fillStyle = mark.color;
    if (mark.mode === 'box') ctx.strokeRect(x, y, dx, dy);
    if (mark.mode === 'cover') {
      ctx.fillStyle = '#161618';
      const left = Math.floor(Math.min(x, x + dx)), top = Math.floor(Math.min(y, y + dy));
      ctx.fillRect(left, top, Math.ceil(Math.max(x, x + dx)) - left, Math.ceil(Math.max(y, y + dy)) - top);
    }
    if (mark.mode === 'arrow') {
      const angle = Math.atan2(dy, dx), tip = Math.min(8 * unit, Math.hypot(dx, dy) * 0.45);
      ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + dx, y + dy);
      for (const side of [-1, 1]) {
        ctx.moveTo(x + dx, y + dy);
        ctx.lineTo(x + dx - tip * Math.cos(angle + side * 0.54), y + dy - tip * Math.sin(angle + side * 0.54));
      }
      ctx.stroke();
    }
    if (mark.mode === 'text') {
      ctx.font = 'bold ' + 8 * unit + 'px sans-serif'; ctx.textAlign = 'left'; ctx.textBaseline = 'top';
      const left = Math.max(0, Math.min(x, width - ctx.measureText(mark.text).width));
      ctx.fillText(mark.text, left, Math.max(0, Math.min(y, height - 10 * unit)), width);
    }
    if (mark.mode === 'number') {
      const r = 7 * unit, cx = Math.max(r, Math.min(width - r, x)), cy = Math.max(r, Math.min(height - r, y));
      ctx.beginPath(); ctx.arc(cx, cy, r, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = mark.color === '#ffffff' ? '#19191c' : '#ffffff';
      ctx.font = 'bold ' + 8 * unit + 'px sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(String(mark.number), cx, cy);
    }
  }
  ctx.restore();
}

module.exports = { colors, modes, drawMarks };
