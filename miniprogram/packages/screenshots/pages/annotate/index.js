const { makePage } = require('../../page');
const { drawMarks, modes, colors } = require('../../annotations');
const { fitDimensions } = require('../../../../utils/geometry');
const engine = require('../../../../utils/image-engine');
const safety = require('../../../../utils/image-safety');
const { active } = require('../../../../utils/tool-session');

Page(makePage('annotate', '截图标注', {
  data: { modes, colors, mode: 'arrow', color: colors[0], text: '', count: 0, redos: 0 },
  async install(images, signal) {
    const [source] = images;
    const viewport = await new Promise(resolve => this.createSelectorQuery().select('#stage').fields({ node: true, size: true }).exec(nodes => resolve(nodes[0])));
    active(signal);
    if (!viewport || !viewport.node || !viewport.width || !viewport.height) throw new Error('画布加载失败，请重新打开工具');
    const bitmap = await engine.loadImage(viewport.node, source.path, signal);
    active(signal);
    this.clearResult(); this._marks = []; this._redo = []; this._draft = null;
    this._bitmap = bitmap; this._viewport = viewport;
    this.setData({ images, count: 0, redos: 0 });
    this.sizeCanvas(viewport.width, viewport.height);
  },
  sizeCanvas(width, height) {
    const canvas = this._viewport.node, image = this.data.images[0];
    const ratio = Math.min(3, wx.getWindowInfo().pixelRatio || 1);
    canvas.width = Math.round(width * ratio); canvas.height = Math.round(height * ratio);
    const scale = Math.min(width / image.width, height / image.height);
    const w = image.width * scale, h = image.height * scale;
    this._view = { x: (width - w) / 2, y: (height - h) / 2, w, h, ratio };
    this.paint();
  },
  onResize() {
    if (!this._viewport) return;
    this.createSelectorQuery().select('#stage').fields({ size: true }).exec(nodes => {
      if (!this._gone && nodes[0] && nodes[0].width) this.sizeCanvas(nodes[0].width, nodes[0].height);
    });
  },
  paint() {
    const canvas = this._viewport.node, ctx = canvas.getContext('2d'), view = this._view;
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height);
    const image = this.data.images[0], scale = view.w * view.ratio / image.width;
    ctx.setTransform(scale, 0, 0, scale, view.x * view.ratio, view.y * view.ratio);
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, image.width, image.height);
    ctx.drawImage(this._bitmap, 0, 0, image.width, image.height);
    ctx.save(); ctx.beginPath(); ctx.rect(0, 0, image.width, image.height); ctx.clip();
    drawMarks(ctx, image.width, image.height, this._draft ? this._marks.concat(this._draft) : this._marks);
    ctx.restore();
  },
  select(e) {
    if (this.locked()) return;
    const { mode, color } = e.currentTarget.dataset;
    if (modes.some(item => item.id === mode)) this.setData({ mode });
    if (colors.includes(color)) this.setData({ color });
  },
  input(e) { if (!this.locked()) this.setData({ text: e.detail.value }); },
  point(e, end) {
    const touch = (end ? e.changedTouches : e.touches)[0];
    if (!touch || !this._view) return null;
    const v = this._view;
    const x = ((touch.x ?? (touch.pageX - e.currentTarget.offsetLeft)) - v.x) / v.w;
    const y = ((touch.y ?? (touch.pageY - e.currentTarget.offsetTop)) - v.y) / v.h;
    if (![x, y].every(Number.isFinite) || (!this._draft && (x < 0 || x > 1 || y < 0 || y > 1))) return null;
    return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)) };
  },
  start(e) {
    if (this.locked() || !this._bitmap || e.touches.length !== 1) return;
    const start = this.point(e, false);
    if (!start) return;
    if (this._marks.length >= 80) return this.setData({ error: '每张截图最多添加 80 个标注' });
    const { mode, color } = this.data, text = this.data.text.trim();
    if (mode === 'text' && !text) return this.setData({ error: '请输入标注文字' });
    this._draft = { start, end: start, mode, color, text, number: this._marks.filter(mark => mark.mode === 'number').length + 1 };
    this.paint();
  },
  move(e) { if (this._draft) { const p = this.point(e, false); if (p) this._draft.end = p; this.paint(); } },
  cancelStroke() { if (this._draft) { this._draft = null; this.paint(); } },
  end(e) {
    if (!this._draft) return;
    const mark = this._draft, p = this.point(e, true);
    if (p) mark.end = p;
    this._draft = null;
    const dx = Math.abs(mark.end.x - mark.start.x) * this._view.w, dy = Math.abs(mark.end.y - mark.start.y) * this._view.h;
    const valid = mark.mode === 'text' || mark.mode === 'number' || (mark.mode === 'arrow' ? Math.hypot(dx, dy) >= 2 : dx >= 2 && dy >= 2);
    if (valid) { this._marks.push(mark); this._redo = []; this.changed(); }
    else this.paint();
  },
  changed() {
    this.clearResult(); this.setData({ count: this._marks.length, redos: this._redo.length, error: '' }); this.paint();
  },
  undo() { if (!this.locked() && this.data.count) { this._redo.push(this._marks.pop()); this.changed(); } },
  redo() { if (!this.locked() && this.data.redos) { this._marks.push(this._redo.pop()); this.changed(); } },
  canGenerate() { return !!this.data.count && !this._draft; },
  async renderOutput(signal) {
    for (const text of new Set(this._marks.filter(mark => mark.mode === 'text').map(mark => mark.text))) {
      await safety.checkText(text, { signal }); active(signal);
    }
    const [source] = this.data.images, size = fitDimensions(source.width, source.height);
    const image = await engine.loadImage(this._work, source.path, signal);
    return engine.renderCanvasImage(this._work, size, ctx => {
      ctx.drawImage(image, 0, 0, size.width, size.height);
      ctx.scale(size.width / source.width, size.height / source.height);
      drawMarks(ctx, source.width, source.height, this._marks);
    }, signal);
  },
}));
