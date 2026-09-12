const engine = require('../../utils/image-engine');
const masks = require('../../utils/portrait-mask');
const { availability, PortraitInference } = require('../../utils/portrait-inference');
const check = require('../../utils/image-safety');
const media = require('../../utils/media-access');
const history = require('../../utils/history');
const failure = (message, code) => Object.assign(new Error(message), { code });

Page({
  data: {
    source: null, ready: false, canvasHeight: 350, hasMask: false, maskOrigin: '',
    choosing: false, busy: false, saving: false, sharing: false, error: '', progress: '',
    supported: false, supportReason: '', width: 0, height: 0, zoom: 100,
    tool: 'move', brush: 20, comparing: false, canUndo: false, canRedo: false,
    backgrounds: [{ id: '', name: '透明' }, { id: '#ffffff', name: '白色' }, { id: '#438edb', name: '蓝色' }, { id: '#d9363e', name: '红色' }],
    background: '', result: null, localMode: false,
  },
  onLoad(query = {}) {
    this._ready = new Promise((resolve, reject) => { this._resolveReady = resolve; this._rejectReady = reject; }); this._ready.catch(() => {});
    const support = availability(); this.setData({ supported: support.supported, supportReason: support.reason });
    if (query.demo === '1') this.loadPath('/images/portrait-demo.jpg');
  },
  onReady() {
    const info = wx.getWindowInfo(); this._ratio = Math.min(info.pixelRatio || 2, 3);
    this.setData({ canvasHeight: Math.min(400, Math.max(280, Math.round(info.windowHeight * 0.48))) });
    this.createSelectorQuery().select('#portraitCanvas').fields({ node: true })
      .select('#portraitWork').fields({ node: true }).select('#portraitComposite').fields({ node: true }).exec((nodes) => {
        if (this._gone) return;
        if (nodes.length !== 3 || nodes.some((item) => !item || !item.node)) {
          const error = new Error('画布未就绪，请重新进入页面'); this._rejectReady(error); this.showError(error); return;
        }
        this._canvas = nodes[0].node; this._work = nodes[1].node; this._composite = nodes[2].node;
        this.setData({ ready: true }); this._resolveReady();
      });
  },
  onResize() { if (this._raster) this.measureCanvas(); },
  onPageScroll(e) { this._scrollTop = e.scrollTop; },
  onUnload() {
    this._gone = true; if (this._signal) this._signal.aborted = true;
    if (this._rejectReady) this._rejectReady(failure('操作已取消', 'CANCELLED'));
    if (this._inference) this._inference.destroy();
    if (this._frame && this._canvas) this._canvas.cancelAnimationFrame(this._frame);
    if (!this.data.busy && !this.data.saving && !this.data.sharing) this.cleanup(this.data.result);
    this._gesture = null; this._editor = null; this._raster = null;
  },
  locked() { return this._gone || this.data.busy || this.data.choosing || this.data.saving || this.data.sharing; },
  active(signal) { if (this._gone || signal.aborted) throw failure('操作已取消', 'CANCELLED'); },
  showError(error) {
    if (!this._gone) this.setData({ error: error && error.message || '操作失败，请重试' }, () => {
      if (!this._gone) wx.pageScrollTo({ selector: '.error-message', duration: 120 });
    });
  },
  cleanup(result) { if (result && result.path) wx.getFileSystemManager().unlink({ filePath: result.path, fail() {} }); },
  invalidate() { this.cleanup(this.data.result); this.setData({ result: null, error: '' }); },
  async chooseImage() {
    if (this.locked()) return;
    this.setData({ choosing: true, error: '' }); let paths;
    try { paths = await media.chooseImages(1, { isActive: () => !this._gone }); }
    catch (error) { if (error.code !== 'CANCELLED') this.showError(error); }
    finally { if (!this._gone) this.setData({ choosing: false }); }
    if (paths && paths[0] && !this._gone) return this.loadPath(paths[0]);
  },
  useDemo() { return this.loadPath('/images/portrait-demo.jpg'); },
  async loadPath(path) {
    if (this.locked()) return;
    this.finishStroke(); const signal = this._signal = { aborted: false };
    this.setData({ busy: true, error: '', progress: '正在读取图片' });
    try {
      const source = await engine.getImageInfo(path); this.active(signal);
      const checkMode = await check.checkImages([source], { signal, allowLocalProcessing: true, onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } }); this.active(signal); await this._ready; this.active(signal);
      const raster = await engine.readPortraitRaster(this._work, source, signal); this.active(signal);
      this.invalidate(); this._raster = raster; this._editor = null; this._metrics = null;
      this.setData({ source, hasMask: false, maskOrigin: '', width: raster.width, height: raster.height, localMode: checkMode === 'local-mode',
        canUndo: false, canRedo: false, comparing: false, tool: 'move' });
      this.updateComposite(); this.measureCanvas();
    } catch (error) { if (error.code !== 'CANCELLED') this.showError(error); }
    finally { if (!this._gone) this.setData({ busy: false, progress: '' }); else this.cleanup(this.data.result); }
  },
  async autoCutout() {
    if (this.locked() || !this._raster) return;
    this.finishStroke();
    const signal = this._signal = { aborted: false }; const raster = this._raster;
    const inference = this._inference = new PortraitInference();
    this.setData({ busy: true, error: '', progress: '正在准备人像' });
    try {
      const support = availability(); if (!support.supported) throw failure(support.reason, 'INFERENCE_UNSUPPORTED');
      const checkMode = await check.checkImages([this.data.source], { signal, allowLocalProcessing: true, onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } });
      this.active(signal); check.assertReady([this.data.source], { allowLocalProcessing: true });
      this.setData({ localMode: checkMode === 'local-mode' });
      if (this._editor) {
        const answer = await new Promise((resolve, reject) => wx.showModal({ title: '重新自动抠图？', content: '将替换当前手动修补的结果。', success: resolve, fail: reject }));
        this.active(signal); if (!answer.confirm) return;
      }
      const started = Date.now(); const input = masks.prepareInput(raster);
      const result = await inference.run(input, (progress) => { if (!this._gone && !signal.aborted) this.setData({ progress }); });
      this.active(signal);
      const mask = masks.resizeMask(result.alpha, raster);
      if (!mask.some((value) => value > 127)) throw new Error('未识别到清晰人像，请更换照片或使用手动修图');
      this._metrics = { loadMs: result.loadMs, inferenceMs: result.inferenceMs, totalMs: Date.now() - started };
      this.installMask(mask, 'auto');
    } catch (error) {
      this._lastInferenceError = { code: error.code || '', message: error.message || '', native: error.nativeMessage || '' };
      if (error.code !== 'CANCELLED') this.showError(error);
    } finally {
      inference.destroy(); if (this._inference === inference) this._inference = null;
      if (!this._gone) this.setData({ busy: false, progress: '' }); else this.cleanup(this.data.result);
    }
  },
  manualCutout() {
    if (this.locked() || !this._raster) return;
    if (!this._editor) this.installMask(masks.originalMask(this._raster), 'manual');
    this.setData({ tool: 'erase', comparing: false }); this.updateComposite(); this.draw();
  },
  installMask(mask, origin) {
    this.invalidate(); this._editor = new masks.MaskEditor(this._raster, mask);
    this.setData({ hasMask: true, maskOrigin: origin, tool: 'move', comparing: false, canUndo: false, canRedo: false });
    this.updateComposite(); this.draw();
  },
  updateComposite() {
    this._compositeDirty = true;
  },
  flushComposite() {
    if (!this._compositeDirty) return;
    if (!this._raster || !this._composite) return;
    const raster = this._raster; this._composite.width = raster.width; this._composite.height = raster.height;
    const ctx = this._composite.getContext('2d'); const image = ctx.createImageData(raster.width, raster.height);
    const original = this.data.comparing || !this._editor;
    image.data.set(original ? raster.data : masks.composite(raster, this._editor.mask, this.data.background));
    ctx.putImageData(image, 0, 0); this._compositeDirty = false;
  },
  setBackground(e) {
    if (this.locked() || !this.data.backgrounds.some((item) => item.id === e.currentTarget.dataset.color)) return;
    this.setData({ background: e.currentTarget.dataset.color }); this.invalidate(); this.updateComposite(); this.draw();
  },
  setTool(e) {
    if (this.locked() || !['move', 'erase', 'restore'].includes(e.currentTarget.dataset.tool)) return;
    this.finishStroke(); this.setData({ tool: e.currentTarget.dataset.tool });
    if (this.data.tool !== 'move' && this.data.comparing) {
      this.setData({ comparing: false }); this.updateComposite(); this.draw();
    }
  },
  setBrush(e) { if (!this.locked()) this.setData({ brush: Math.max(4, Math.min(60, Number(e.detail.value) || 20)) }); },
  toggleCompare() {
    if (this.locked() || !this._editor) return;
    this.finishStroke(); this.setData({ comparing: !this.data.comparing }); this.updateComposite(); this.draw();
  },
  undo() { if (!this.locked() && this._editor && this._editor.undo()) this.edited(); },
  redo() { if (!this.locked() && this._editor && this._editor.redo()) this.edited(); },
  edited() {
    this.invalidate(); this.setData({ canUndo: !!this._editor.undoStack.length, canRedo: !!this._editor.redoStack.length });
    this.updateComposite(); this.draw();
  },
  measureCanvas() {
    if (this._gone || !this._raster) return;
    this.createSelectorQuery().select('#portraitCanvas').fields({ size: true }).exec((nodes) => {
      if (this._gone || !nodes[0] || !nodes[0].width) return;
      this._viewport = nodes[0]; this._canvas.width = Math.round(nodes[0].width * this._ratio); this._canvas.height = Math.round(nodes[0].height * this._ratio);
      this.fitView();
    });
  },
  fitView() {
    if (!this._raster || !this._viewport) return;
    const r = this._raster; const v = this._viewport; const scale = Math.min(v.width / r.width, v.height / r.height);
    this._baseScale = scale; this._view = { scale, x: (v.width - r.width * scale) / 2, y: (v.height - r.height * scale) / 2 };
    this.setData({ zoom: 100 }); this.draw();
  },
  zoomView(e) { if (!this.locked() && this._view) this.scaleView(Number(e.currentTarget.dataset.factor), this._viewport.width / 2, this._viewport.height / 2); },
  scaleView(factor, x, y) {
    if (![factor, x, y].every(Number.isFinite) || factor <= 0) return;
    const view = this._view; const scale = Math.max(this._baseScale, Math.min(this._baseScale * 8, view.scale * factor));
    this._view = { scale, x: x - (x - view.x) * scale / view.scale, y: y - (y - view.y) * scale / view.scale };
    this.clampView(); this.setData({ zoom: Math.round(scale / this._baseScale * 100) }); this.draw();
  },
  clampView() {
    const view = this._view; const v = this._viewport; const r = this._raster;
    view.x = Math.min(v.width - 24, Math.max(24 - r.width * view.scale, view.x));
    view.y = Math.min(v.height - 24, Math.max(24 - r.height * view.scale, view.y));
  },
  draw() {
    if (this._gone || !this._view || this._frame) return;
    this._frame = this._canvas.requestAnimationFrame(() => {
      this._frame = null; if (this._gone || !this._raster) return;
      this.flushComposite();
      const ctx = this._canvas.getContext('2d'); const v = this._viewport; const view = this._view;
      ctx.setTransform(this._ratio, 0, 0, this._ratio, 0, 0);
      ctx.fillStyle = '#f6f7f6'; ctx.fillRect(0, 0, v.width, v.height);
      ctx.fillStyle = '#e2e7e4';
      for (let y = 0; y < v.height; y += 12) for (let x = 0; x < v.width; x += 12) if ((x / 12 + y / 12) % 2) ctx.fillRect(x, y, 12, 12);
      ctx.drawImage(this._composite, view.x, view.y, this._raster.width * view.scale, this._raster.height * view.scale);
    });
  },
  point(touch, e) {
    if (Number.isFinite(touch.x) && Number.isFinite(touch.y)) return { x: touch.x, y: touch.y };
    return { x: (touch.pageX === undefined ? touch.clientX : touch.pageX) - e.currentTarget.offsetLeft,
      y: (touch.pageY === undefined ? touch.clientY + (this._scrollTop || 0) : touch.pageY) - e.currentTarget.offsetTop };
  },
  touchStart(e) {
    if (this.locked() || !this._view || !e.touches.length) return;
    this.finishStroke(); const p = this.point(e.touches[0], e);
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    this._gesture = { x: p.x, y: p.y };
    if (e.touches.length > 1) {
      const b = this.point(e.touches[1], e); this._gesture = { pinch: Math.hypot(p.x - b.x, p.y - b.y), x: (p.x + b.x) / 2, y: (p.y + b.y) / 2 };
      if (!Number.isFinite(this._gesture.pinch) || !this._gesture.pinch) this._gesture = null;
    } else this.paintAt(p);
  },
  touchMove(e) {
    if (this.locked() || !this._gesture || !e.touches.length) return;
    const p = this.point(e.touches[0], e); const g = this._gesture;
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (e.touches.length > 1) {
      if (!g.pinch) { this.touchStart(e); return; }
      const b = this.point(e.touches[1], e); const distance = Math.hypot(p.x - b.x, p.y - b.y); const x = (p.x + b.x) / 2; const y = (p.y + b.y) / 2;
      this.scaleView(distance / g.pinch, g.x, g.y); this._view.x += x - g.x; this._view.y += y - g.y;
      this.clampView(); this.draw(); this._gesture = { pinch: distance, x, y }; return;
    }
    if (g.pinch) return;
    if (this.data.tool === 'move') { this._view.x += p.x - g.x; this._view.y += p.y - g.y; this.clampView(); this.draw(); }
    else this.paintAt(p);
    g.x = p.x; g.y = p.y;
  },
  paintAt(point) {
    if (!this._editor || this.data.comparing || this.data.tool === 'move') return;
    const view = this._view; const p = { x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale };
    const r = this._raster;
    if (p.x < 0 || p.y < 0 || p.x >= r.width || p.y >= r.height) { this._gesture.last = null; return; }
    const previous = this._gesture.last || p; const radius = this.data.brush / (2 * view.scale);
    const steps = Math.max(1, Math.ceil(Math.hypot(p.x - previous.x, p.y - previous.y) / Math.max(1, radius * 0.4)));
    for (let i = 0; i <= steps; i++) this._editor.brush(previous.x + (p.x - previous.x) * i / steps, previous.y + (p.y - previous.y) * i / steps, radius, this.data.tool === 'restore');
    this._gesture.last = p; this.updateComposite(); this.draw();
  },
  finishStroke() { this._gesture = null; if (this._editor && this._editor.commit()) this.edited(); },
  touchEnd() { this.finishStroke(); },
  cancel() { if (this._signal) this._signal.aborted = true; if (this._inference) this._inference.destroy(); },
  async exportResult() {
    if (this.locked() || !this._editor) return;
    this.finishStroke(); const signal = this._signal = { aborted: false }; const raster = this._raster; let output; let accepted = false;
    this.setData({ busy: true, error: '', progress: '正在生成图片' });
    try {
      if (!this._editor.mask.some((value) => value > 0)) throw new Error('人像已全部擦除，请恢复后再导出');
      const pixels = masks.composite(raster, this._editor.mask, this.data.background);
      output = await engine.renderCanvasImage(this._work, raster, (ctx) => {
        const image = ctx.createImageData(raster.width, raster.height); image.data.set(pixels); ctx.putImageData(image, 0, 0);
      }, signal);
      this.active(signal); output.label = this.data.background ? '人像换底' : '透明人像';
      const checkMode = await check.checkImages([output], { signal, allowLocalProcessing: true, sources: [this.data.source], onProgress: ({ label }) => {
        if (!this._gone && !signal.aborted) this.setData({ progress: label });
      } }); this.active(signal); check.assertReady([output], { allowLocalProcessing: true });
      const localMode = checkMode === 'local-mode';
      this.invalidate(); accepted = true; this.setData({ result: output, localMode });
      try { check.assertReady([output]); await history.addHistory([output], 'portrait'); }
      catch (_) { this.showError(new Error('历史保存失败，图片仍可保存或分享')); }
      if (!this._gone) wx.pageScrollTo({ selector: '#portraitResult', duration: 150 });
    } catch (error) { if (error.code !== 'CANCELLED') this.showError(error); }
    finally {
      if (!accepted) this.cleanup(output);
      if (!this._gone) this.setData({ busy: false, progress: '' }); else this.cleanup(this.data.result);
    }
  },
  previewResult() { if (!this.locked() && this.data.result) wx.previewImage({ urls: [this.data.result.path], showmenu: false }); },
  async saveResult() {
    if (this.locked() || !this.data.result) return;
    this.setData({ saving: true, error: '' });
    try {
      await media.saveImages([this.data.result], { isActive: () => !this._gone, assertReady: check.assertReady,
        onLocalMode: () => this.setData({ localMode: true }) });
      if (!this._gone) wx.showToast({ title: '已保存到相册', icon: 'success' });
    } catch (error) { if (error.code !== 'CANCELLED') this.showError(error); }
    finally { if (!this._gone) this.setData({ saving: false }); else this.cleanup(this.data.result); }
  },
  async shareResult() {
    if (this.locked() || !this.data.result) return;
    this.setData({ sharing: true, error: '' });
    try { await media.shareImage(this.data.result, { isActive: () => !this._gone, assertReady: check.assertReady,
      onLocalMode: () => this.setData({ localMode: true }) }); }
    catch (error) { if (error.code !== 'CANCELLED') this.showError(error); }
    finally { if (!this._gone) this.setData({ sharing: false }); else this.cleanup(this.data.result); }
  },
  onShareAppMessage() { return { title: 'LightPic Tool · 人像抠图', path: '/pages/portrait/index', imageUrl: '/images/logo.png' }; },
});
