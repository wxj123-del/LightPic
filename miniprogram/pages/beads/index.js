const engine = require('../../utils/image-engine');
const model = require('../../utils/bead-pattern');
const renderer = require('../../utils/bead-renderer');
const draft = require('../../utils/bead-draft');
const { COLORS, PALETTES, getPalette } = require('../../data/bead-palette');
const imageCheck = require('../../utils/image-safety');
const media = require('../../utils/media-access');
const history = require('../../utils/history');

const wxCall = (method, args) => new Promise((resolve, reject) => wx[method](Object.assign({}, args, { success: resolve, fail: reject })));
const cancelled = () => Object.assign(new Error('操作已取消'), { code: 'CANCELLED' });

Page({
  data: {
    source: null, config: Object.assign({}, model.DEFAULTS), palettes: PALETTES, paletteIndex: 0,
    hasPattern: false, hasDraft: false, canvasReady: false, canvasHeight: 320,
    importing: false, choosing: false, working: false, saving: false, sharing: false,
    error: '', progress: '', draftStatus: '', configDirty: false, localMode: false,
    tab: 'colors', tool: 'move', tools: [
      { id: 'move', name: '移动', icon: 'hand' }, { id: 'paint', name: '画笔', icon: 'pencil' },
      { id: 'erase', name: '橡皮', icon: 'eraser' }, { id: 'pick', name: '取色', icon: 'pipette' },
      { id: 'highlight', name: '高亮', icon: 'scan' },
    ],
    width: 0, height: 0, total: 0, colorCount: 0, empty: 0, used: [], swatches: [],
    selectedId: -1, selectedCode: '', selectedHex: '#ffffff', selectedCount: 0,
    paletteScope: 'used', search: '', replaceFrom: null, replaceCount: 0,
    canUndo: false, canRedo: false, codes: true, zoom: 100,
    tiled: false, results: [], exportCount: 0,
  },
  onLoad(query = {}) {
    this._canvasReady = new Promise((resolve, reject) => { this._resolveCanvas = resolve; this._rejectCanvas = reject; });
    this._canvasReady.catch(() => {});
    try { this._draft = draft.readDraft(); this.setData({ hasDraft: !!this._draft }); }
    catch (err) { this.showError(err); }
    if (query.demo === '1') this.loadPath('/images/sample.jpg');
  },
  onReady() {
    const window = typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : wx.getSystemInfoSync();
    this._pixelRatio = Math.min(window.pixelRatio || 2, 3);
    this.setData({ canvasHeight: Math.min(380, Math.max(260, Math.round(window.windowHeight * 0.43))) });
    this.createSelectorQuery().select('#beadCanvas').fields({ node: true })
      .select('#beadWorkCanvas').fields({ node: true }).exec((nodes) => {
        if (this._gone) return;
        if (!nodes[0] || !nodes[0].node || !nodes[1] || !nodes[1].node) {
          const error = new Error('画布未就绪，请重新进入拼豆页面');
          this._rejectCanvas(error); this.showError(error); return;
        }
        this._canvas = nodes[0].node; this._workCanvas = nodes[1].node;
        this._resolveCanvas(this._workCanvas); this.setData({ canvasReady: true });
        if (this._editor) this.refreshCanvas();
      });
  },
  onResize() { if (this._editor) this.refreshCanvas(); },
  onPageScroll(e) { this._scrollTop = e.scrollTop; },
  onUnload() {
    this.finishStroke(); this.persistDraft();
    this._gone = true; if (this._signal) this._signal.aborted = true;
    clearTimeout(this._draftTimer);
    if (this._drawFrame && this._canvas) this._canvas.cancelAnimationFrame(this._drawFrame);
    if (!this.data.working && !this.data.saving && !this.data.sharing) this.cleanup(this.data.results);
  },
  locked() { return this._gone || this.data.choosing || this.data.importing || this.data.working || this.data.saving || this.data.sharing; },
  assertActive(signal) { if (this._gone || (signal && signal.aborted)) throw cancelled(); },
  showError(err) {
    if (!this._gone) this.setData({ error: err && err.message || '操作失败，请重试' }, () => {
      if (!this._gone) wx.pageScrollTo({ selector: '.error-message', duration: 150 });
    });
  },
  cleanup(results) {
    for (const result of results || []) if (result.path) wx.getFileSystemManager().unlink({ filePath: result.path, fail() {} });
  },
  invalidateResults() {
    this.cleanup(this.data.results); this.setData({ results: [], error: '' });
  },
  async chooseImage() {
    if (this.locked()) return;
    this.setData({ choosing: true, error: '' });
    let paths;
    try { paths = await media.chooseImages(1, { isActive: () => !this._gone }); }
    catch (err) { if (err.code !== 'CANCELLED') this.showError(err); }
    finally { if (!this._gone) this.setData({ choosing: false }); }
    if (paths && paths[0] && !this._gone) return this.loadPath(paths[0]);
  },
  useDemo() { return this.loadPath('/images/sample.jpg'); },
  async loadPath(path) {
    if (this.locked()) return;
    const signal = this._signal = { aborted: false };
    this.setData({ importing: true, error: '', progress: '正在读取图片' });
    try {
      const source = await engine.getImageInfo(path); this.assertActive(signal);
      const checkMode = await imageCheck.checkImages([source], { signal, allowLocalProcessing: true, onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } }); this.assertActive(signal);
      const dimensions = this.data.config.keepRatio ? model.fitGrid(source.width, source.height, 'width', Number(this.data.config.width) || 64) : {};
      const config = Object.assign({}, this.data.config, dimensions);
      this.setData({ source, config, configDirty: !!this._editor, tab: this._editor ? 'settings' : this.data.tab, localMode: checkMode === 'local-mode' });
    } catch (err) { this.showError(err); }
    finally { if (!this._gone) this.setData({ importing: false, progress: '' }); }
  },
  changeConfig(e) {
    if (this.locked()) return;
    const key = e.currentTarget.dataset.key;
    if (!Object.prototype.hasOwnProperty.call(model.DEFAULTS, key)) return;
    let value = e.detail.value;
    if (['width', 'height', 'maxColors', 'merge'].includes(key)) value = value === '' ? '' : Number(value);
    if (key === 'palette') value = PALETTES[Number(value)].id;
    const config = Object.assign({}, this.data.config, { [key]: value });
    const source = this.data.source;
    if (source && config.keepRatio && (key === 'keepRatio' || key === 'width' || key === 'height') && Number.isInteger(Number(value)) && Number(value) > 0) {
      Object.assign(config, model.fitGrid(source.width, source.height, key === 'height' ? 'height' : 'width', key === 'keepRatio' ? Number(config.width) || 64 : Number(value)));
    }
    this.setData({ config, paletteIndex: PALETTES.findIndex((item) => item.id === config.palette), configDirty: !!this._editor, error: '' });
  },
  setSize(e) {
    this.changeConfig({ currentTarget: { dataset: { key: 'width' } }, detail: { value: Number(e.currentTarget.dataset.size) } });
    if (!this.data.config.keepRatio) this.changeConfig({ currentTarget: { dataset: { key: 'height' } }, detail: { value: Number(e.currentTarget.dataset.size) } });
  },
  async generate() {
    if (this.locked() || !this.data.source) return;
    let config;
    try { config = model.settings(this.data.config); } catch (err) { this.showError(err); return; }
    this.finishStroke();
    const signal = this._signal = { aborted: false };
    this.setData({ working: true, progress: '正在生成图纸', error: '' });
    try {
      if (this._editor) {
        const answer = await wxCall('showModal', { title: '重新生成图纸？', content: '当前图纸上的手动修改会被替换。', confirmText: '重新生成' });
        this.assertActive(signal); if (!answer.confirm) return;
      }
      const checkMode = await imageCheck.checkImages([this.data.source], { signal, allowLocalProcessing: true, onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } });
      this.assertActive(signal); imageCheck.assertReady([this.data.source], { allowLocalProcessing: true });
      this.setData({ localMode: checkMode === 'local-mode' });
      this.setData({ progress: '正在生成图纸' });
      const canvas = await this._canvasReady; this.assertActive(signal);
      const rgba = await engine.sampleImagePixels(canvas, this.data.source, config, signal);
      this.assertActive(signal);
      const pattern = model.createPattern(rgba, config);
      if (!pattern.cells.some((id) => id >= 0)) throw new Error('没有可用的色块，请关闭去白底或更换图片');
      this.assertActive(signal);
      this.installPattern(pattern, config);
      wx.pageScrollTo({ scrollTop: 0, duration: 150 });
    } catch (err) { this.showError(err); }
    finally { if (!this._gone) this.setData({ working: false, progress: '' }); else this.cleanup(this.data.results); }
  },
  installPattern(pattern, config) {
    this.invalidateResults(); this._editor = new model.BeadEditor(pattern); this._appliedConfig = Object.assign({}, config);
    const used = model.inventory(pattern); const selected = used[0] || COLORS[0];
    this.setData({ hasPattern: true, hasDraft: false, config, configDirty: false, tab: 'colors', tool: 'move',
      paletteIndex: PALETTES.findIndex((item) => item.id === config.palette), search: '', paletteScope: 'used', replaceFrom: null,
      selectedId: selected.id, selectedCode: selected.code, selectedHex: selected.hex,
      tiled: Math.max(pattern.width, pattern.height) > 80 });
    this.syncPattern(); this.refreshCanvas(); this.persistDraft();
  },
  restoreDraft() {
    if (this.locked() || !this._draft) return;
    this.installPattern(this._draft.pattern, this._draft.config);
  },
  persistDraft() {
    clearTimeout(this._draftTimer);
    if (!this._editor || !this._appliedConfig) return;
    try { draft.saveDraft(this._editor.pattern, this._appliedConfig); if (!this._gone) this.setData({ draftStatus: '草稿已保存' }); }
    catch (_) { if (!this._gone) this.setData({ draftStatus: '草稿未保存，请及时导出' }); }
  },
  syncPattern() {
    const pattern = this._editor.pattern; const used = model.inventory(pattern);
    const total = used.reduce((sum, item) => sum + item.count, 0);
    const replaceCount = this.data.replaceFrom ? (used.find((item) => item.id === this.data.replaceFrom.id) || {}).count || 0 : 0;
    this.setData({ used, total, colorCount: used.length, width: pattern.width, height: pattern.height,
      empty: pattern.cells.length - total, canUndo: !!this._editor.undoStack.length, canRedo: !!this._editor.redoStack.length,
      selectedCount: (used.find((item) => item.id === this.data.selectedId) || {}).count || 0,
      replaceCount, replaceFrom: replaceCount ? this.data.replaceFrom : null,
      exportCount: renderer.exportSheets(pattern, this.data.tiled).length });
    this.updateSwatches();
  },
  edited() {
    this.invalidateResults(); this.syncPattern(); this.setData({ draftStatus: '正在保存草稿' });
    clearTimeout(this._draftTimer); this._draftTimer = setTimeout(() => this.persistDraft(), 300); this.draw();
  },
  finishStroke() {
    this._gesture = null;
    if (this._editor && this._editor.commit()) this.edited();
  },
  undo() { if (!this.locked() && this._editor && this._editor.undo()) this.edited(); },
  redo() { if (!this.locked() && this._editor && this._editor.redo()) this.edited(); },
  setTool(e) {
    if (this.locked()) return;
    this.finishStroke(); this.setData({ tool: e.currentTarget.dataset.tool, replaceFrom: null }); this.draw();
  },
  setTab(e) { if (!this.locked()) this.setData({ tab: e.currentTarget.dataset.tab }); },
  setScope(e) { this.setData({ paletteScope: e.currentTarget.dataset.scope }); this.updateSwatches(); },
  searchColor(e) { this.setData({ search: e.detail.value }); this.updateSwatches(); },
  updateSwatches() {
    if (!this._editor) return;
    const search = this.data.search.trim().toUpperCase();
    const colors = this.data.paletteScope === 'all' ? getPalette(this._editor.pattern.palette) : this.data.used;
    this.setData({ swatches: colors.filter((item) => !search || item.code.includes(search)).map((item) => ({ id: item.id, code: item.code, hex: item.hex })) });
  },
  selectColor(e) {
    if (this.locked() || !this._editor) return;
    const id = Number(e.currentTarget.dataset.id); const color = getPalette(this._editor.pattern.palette)[id];
    if (!color) return;
    this.setData({ selectedId: id, selectedCode: color.code, selectedHex: color.hex,
      selectedCount: (this.data.used.find((item) => item.id === id) || {}).count || 0 }); this.draw();
  },
  beginReplace() {
    if (this.locked() || !this.data.selectedCount) return;
    this.setData({ replaceFrom: COLORS[this.data.selectedId], replaceCount: this.data.selectedCount, paletteScope: 'all', search: '' }); this.updateSwatches();
  },
  cancelReplace() { this.setData({ replaceFrom: null }); },
  replaceColor() {
    if (this.locked() || !this.data.replaceFrom || !this._editor) return;
    const changed = this._editor.replace(this.data.replaceFrom.id, this.data.selectedId);
    this.setData({ replaceFrom: null }); if (changed) this.edited();
  },
  toggleCodes(e) { this.setData({ codes: e.detail.value }); this.draw(); },
  toggleTiles(e) { if (!this.locked()) { this.invalidateResults(); this.setData({ tiled: e.detail.value }); this.syncPattern(); } },
  refreshCanvas() {
    if (this._gone || !this._canvas || !this._editor) return;
    this.createSelectorQuery().select('#beadCanvas').fields({ size: true }).exec((nodes) => {
      if (this._gone || !nodes[0] || !nodes[0].width) return;
      this._viewport = { width: nodes[0].width, height: nodes[0].height };
      this._canvas.width = Math.round(nodes[0].width * this._pixelRatio);
      this._canvas.height = Math.round(nodes[0].height * this._pixelRatio);
      this.fitView();
    });
  },
  fitView() {
    if (!this._viewport || !this._editor) return;
    const pattern = this._editor.pattern; const size = this._viewport;
    this._baseCell = Math.min((size.width - 56) / pattern.width, (size.height - 56) / pattern.height);
    this._view = { cell: this._baseCell, x: (size.width - pattern.width * this._baseCell) / 2, y: (size.height - pattern.height * this._baseCell) / 2 };
    this.setData({ zoom: 100 }); this.draw();
  },
  zoomView(e) {
    if (!this._viewport || this.locked()) return;
    this.scaleView(Number(e.currentTarget.dataset.factor), this._viewport.width / 2, this._viewport.height / 2);
  },
  scaleView(factor, x, y) {
    const view = this._view; const cell = Math.min(Math.max(48, this._baseCell), Math.max(this._baseCell, view.cell * factor));
    const scale = cell / view.cell;
    this._view = { cell, x: x - (x - view.x) * scale, y: y - (y - view.y) * scale };
    this.clampView(); this.setData({ zoom: Math.round(cell / this._baseCell * 100) }); this.draw();
  },
  clampView() {
    const pattern = this._editor.pattern; const view = this._view; const size = this._viewport;
    view.x = Math.min(size.width - 24, Math.max(24 - pattern.width * view.cell, view.x));
    view.y = Math.min(size.height - 24, Math.max(24 - pattern.height * view.cell, view.y));
  },
  draw() {
    if (this._gone || !this._canvas || !this._editor || !this._view || this._drawFrame) return;
    this._drawFrame = this._canvas.requestAnimationFrame(() => {
      this._drawFrame = null; if (this._gone) return;
      const ctx = this._canvas.getContext('2d'); const ratio = this._pixelRatio;
      ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
      ctx.fillStyle = '#f3f5f4'; ctx.fillRect(0, 0, this._viewport.width, this._viewport.height);
      const view = this._view; const pattern = this._editor.pattern;
      // Draw only visible cells when zoomed; coordinates stay in the original grid.
      const startX = Math.max(0, Math.floor(-view.x / view.cell)); const startY = Math.max(0, Math.floor(-view.y / view.cell));
      const endX = Math.min(pattern.width, Math.ceil((this._viewport.width - view.x) / view.cell));
      const endY = Math.min(pattern.height, Math.ceil((this._viewport.height - view.y) / view.cell));
      renderer.drawGrid(ctx, pattern, { x: view.x + startX * view.cell, y: view.y + startY * view.cell,
        startX, startY, width: Math.max(0, endX - startX), height: Math.max(0, endY - startY), cell: view.cell,
        axes: startX === 0 && startY === 0 && endX === pattern.width && endY === pattern.height,
        codes: this.data.codes, highlight: this.data.tool === 'highlight' ? this.data.selectedId : -1 });
    });
  },
  touchPoint(touch, event) {
    if (Number.isFinite(touch.x) && Number.isFinite(touch.y)) return { x: touch.x, y: touch.y };
    const target = event.currentTarget || {};
    return { x: (touch.pageX === undefined ? touch.clientX : touch.pageX) - target.offsetLeft,
      y: (touch.pageY === undefined ? touch.clientY + (this._scrollTop || 0) : touch.pageY) - target.offsetTop };
  },
  cellAt(point) {
    const x = Math.floor((point.x - this._view.x) / this._view.cell); const y = Math.floor((point.y - this._view.y) / this._view.cell);
    const pattern = this._editor.pattern;
    return x >= 0 && y >= 0 && x < pattern.width && y < pattern.height ? { x, y, index: y * pattern.width + x } : null;
  },
  touchStart(e) {
    if (this.locked() || !this._view || !e.touches.length) return;
    this.finishStroke();
    const p = this.touchPoint(e.touches[0], e);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (e.touches.length > 1) {
      const second = this.touchPoint(e.touches[1], e);
      this._gesture = { pinch: Math.hypot(p.x - second.x, p.y - second.y), x: (p.x + second.x) / 2, y: (p.y + second.y) / 2 }; return;
    }
    this._gesture = { x: p.x, y: p.y, lastCell: null };
    this.applyTouch(p);
  },
  touchMove(e) {
    if (this.locked() || !this._gesture || !e.touches.length) return;
    const p = this.touchPoint(e.touches[0], e); const gesture = this._gesture;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (e.touches.length > 1) {
      if (!gesture.pinch) { this.touchStart(e); return; }
      const second = this.touchPoint(e.touches[1], e); const distance = Math.hypot(p.x - second.x, p.y - second.y);
      const x = (p.x + second.x) / 2; const y = (p.y + second.y) / 2;
      if (gesture.pinch > 0) this.scaleView(distance / gesture.pinch, gesture.x, gesture.y);
      this._view.x += x - gesture.x; this._view.y += y - gesture.y; this.clampView(); this.draw();
      this._gesture = { pinch: distance, x, y }; return;
    }
    if (gesture.pinch) return;
    if (this.data.tool === 'move') {
      this._view.x += p.x - gesture.x; this._view.y += p.y - gesture.y; this.clampView(); this.draw();
    } else this.applyTouch(p);
    gesture.x = p.x; gesture.y = p.y;
  },
  applyTouch(point) {
    const cell = this.cellAt(point); const tool = this.data.tool;
    if (!cell) { this._gesture.lastCell = null; return; }
    if (tool === 'pick' || tool === 'highlight') {
      const id = this._editor.pattern.cells[cell.index]; if (id >= 0) this.selectColor({ currentTarget: { dataset: { id } } }); return;
    }
    if (tool !== 'paint' && tool !== 'erase') return;
    const color = tool === 'erase' ? -1 : this.data.selectedId;
    const last = this._gesture.lastCell || cell; const steps = Math.max(Math.abs(cell.x - last.x), Math.abs(cell.y - last.y), 1);
    let changed = false;
    for (let i = 0; i <= steps; i++) {
      const x = Math.round(last.x + (cell.x - last.x) * i / steps); const y = Math.round(last.y + (cell.y - last.y) * i / steps);
      changed = this._editor.paint(y * this._editor.pattern.width + x, color) || changed;
    }
    this._gesture.lastCell = cell;
    if (changed) this.draw();
  },
  touchEnd() { this.finishStroke(); },
  cancelWork() { if (this._signal) this._signal.aborted = true; this.setData({ progress: '正在取消' }); },
  async exportPattern() {
    if (this.locked() || !this._editor || !this.data.total) return;
    this.finishStroke();
    const signal = this._signal = { aborted: false }; const outputs = []; let accepted = false;
    this.setData({ working: true, progress: '正在导出图纸', error: '' });
    try {
      const canvas = await this._canvasReady; this.assertActive(signal);
      const pattern = this._editor.pattern; const sheets = renderer.exportSheets(pattern, this.data.tiled);
      for (const sheet of sheets) {
        this.assertActive(signal); this.setData({ progress: `正在导出 ${outputs.length + 1}/${sheets.length}` });
        const result = await engine.renderCanvasImage(canvas, sheet, (ctx) => renderer.drawSheet(ctx, pattern, sheet), signal);
        outputs.push(Object.assign({}, result, { label: sheet.label, id: outputs.length }));
      }
      const checkMode = await imageCheck.checkImages(outputs, { signal, allowLocalProcessing: true,
        sources: this.data.source ? [this.data.source] : undefined, onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } }); this.assertActive(signal); imageCheck.assertReady(outputs, { allowLocalProcessing: true });
      const localMode = checkMode === 'local-mode';
      this.invalidateResults(); accepted = true; this.setData({ results: outputs, localMode });
      try {
        imageCheck.assertReady(outputs);
        const saved = await history.addHistory(outputs, 'beads');
        this.assertActive(signal);
        if (saved.length < outputs.length) this.showError(new Error(`历史保留了 ${saved.length}/${outputs.length} 张，请及时保存其余图片`));
      } catch (err) { if (err.code !== 'CANCELLED') this.showError(new Error('历史写入失败，图纸仍可保存和分享')); }
      if (!this._gone) wx.pageScrollTo({ selector: '#beadResults', duration: 200 });
    } catch (err) { this.showError(err); }
    finally {
      if (!accepted) this.cleanup(outputs);
      if (this._gone) { if (accepted) this.cleanup(outputs); else this.cleanup(this.data.results); }
      else this.setData({ working: false, progress: '' });
    }
  },
  previewResult(e) {
    const result = this.data.results[Number(e.currentTarget.dataset.index)];
    if (result && !this.locked()) wx.previewImage({ current: result.path, urls: this.data.results.map((item) => item.path), showmenu: false });
  },
  async saveResults(e) {
    if (this.locked() || !this.data.results.length) return;
    const index = e && e.currentTarget.dataset.index;
    const results = index === undefined ? this.data.results : [this.data.results[Number(index)]];
    if (!results[0]) return;
    this.setData({ saving: true, error: '' }); let saved = 0;
    try {
      await media.saveImages(results, { isActive: () => !this._gone, assertReady: imageCheck.assertReady,
        onLocalMode: () => this.setData({ localMode: true }), onSaved: (value) => { saved = value; } });
      if (!this._gone) wx.showToast({ title: `已保存 ${saved} 张`, icon: 'success' });
    } catch (err) { if (err.code !== 'CANCELLED') this.showError(new Error(`已保存 ${saved} 张。${err.message || '保存失败，请重试'}`)); }
    finally { if (!this._gone) this.setData({ saving: false }); else this.cleanup(this.data.results); }
  },
  async shareResult(e) {
    if (this.locked()) return;
    const result = this.data.results[Number(e.currentTarget.dataset.index)]; if (!result) return;
    this.setData({ sharing: true, error: '' });
    try { await media.shareImage(result, { isActive: () => !this._gone, assertReady: imageCheck.assertReady,
      onLocalMode: () => this.setData({ localMode: true }) }); }
    catch (err) { if (err.code !== 'CANCELLED') this.showError(err); }
    finally { if (!this._gone) this.setData({ sharing: false }); else this.cleanup(this.data.results); }
  },
  onShareAppMessage() { return { title: 'LightPic Tool · 拼豆图纸', path: '/pages/beads/index', imageUrl: '/images/logo.png' }; },
});
