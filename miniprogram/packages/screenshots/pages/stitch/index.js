const { makePage } = require('../../page');
const stitch = require('../../stitch');
const engine = require('../../../../utils/image-engine');
const { active } = require('../../../../utils/tool-session');

Page(makePage('stitch', '聊天长截图', {
  data: { joins: [], selected: 0, seam: null, layout: null },
  async install(images, signal) {
    const features = images.length >= 2 ? await stitch.signatures(this._work, images, signal) : [];
    active(signal);
    const joins = images.slice(1).map((image, i) => {
      const before = images[i], pair = before.id + ':' + image.id;
      const previous = this.data.joins.find(join => join.pair === pair);
      return previous || { ...stitch.detectJoin(features[i], features[i + 1]), pair, index: i };
    }).map((join, index) => ({ ...join, index }));
    this.clearResult(); this.update(images, joins, Math.min(this.data.selected, Math.max(0, joins.length - 1)));
  },
  update(images, joins, selected) {
    let layout = null, error = '';
    if (images.length >= 2) {
      try { layout = stitch.plan(images, joins); } catch (e) { error = e.message; }
    }
    const join = joins[selected];
    const seam = join ? { ...join, upper: images[selected], lower: images[selected + 1] } : null;
    this.setData({ images, joins, selected, seam, layout, error });
  },
  arrange(event) {
    const { index, direction } = event.currentTarget.dataset;
    const images = this.data.images.slice(), from = Number(index), to = from + Number(direction);
    if (!images[from]) return;
    if (direction === 'remove') images.splice(from, 1);
    else if (images[to]) [images[from], images[to]] = [images[to], images[from]];
    else return;
    return this.run('正在匹配重叠区域', signal => this.install(images, signal));
  },
  selectJoin(e) {
    const i = Number(e.currentTarget.dataset.index);
    if (!this.locked() && this.data.joins[i]) this.update(this.data.images, this.data.joins, i);
  },
  trim(e) {
    if (this.locked() || !this.data.seam) return;
    const { key, step } = e.currentTarget.dataset;
    if (!['top', 'bottom'].includes(key)) return;
    const { seam, selected, images } = this.data, joins = this.data.joins.slice();
    const limit = (key === 'top' ? seam.lower : seam.upper).height - 1;
    const raw = step !== undefined ? seam[key] + Number(step) : Number(e.detail.value);
    if (!Number.isFinite(raw)) return;
    joins[selected] = { ...joins[selected], [key]: Math.max(0, Math.min(limit, Math.round(raw))), manual: true };
    this.clearResult(); this.update(images, joins, selected);
  },
  canGenerate() { return !!this.data.layout; },
  renderOutput(signal) {
    const { images, layout } = this.data;
    return engine.renderCanvasImage(this._work, layout, ctx => stitch.draw(ctx, this._work, images, layout, signal), signal);
  },
}));
