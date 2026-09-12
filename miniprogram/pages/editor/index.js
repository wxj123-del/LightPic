const engine = require('../../utils/image-engine');
const history = require('../../utils/history');
const geometry = require('../../utils/geometry');
const imageCheck = require('../../utils/image-safety');
const media = require('../../utils/media-access');

const TOOLS = [
  { id: 'compress', name: '压缩' }, { id: 'crop', name: '裁剪' },
  { id: 'resize', name: '尺寸' }, { id: 'watermark', name: '水印' },
  { id: 'grid', name: '切图' }, { id: 'collage', name: '拼图' },
  { id: 'convert', name: '格式' },
  { id: 'pixelate', name: '像素化' },
];
const RATIOS = [
  { label: '自由', value: 0 }, { label: '1:1', value: 1 },
  { label: '4:3', value: 4 / 3 }, { label: '3:4', value: 3 / 4 },
  { label: '16:9', value: 16 / 9 }, { label: '9:16', value: 9 / 16 },
];
const SIZE_PRESETS = [
  { label: '原始尺寸', width: 0, height: 0 }, { label: '长边 1080 px', edge: 1080 },
  { label: '长边 1920 px', edge: 1920 }, { label: '头像 512 × 512', width: 512, height: 512 },
  { label: '封面 1200 × 900', width: 1200, height: 900 },
];
const sizeText = (n) => n >= 1048576 ? `${(n / 1048576).toFixed(2)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;
const cloneDefaults = () => Object.assign({}, engine.DEFAULT_OPTIONS, { crop: null });
const wxCall = (name, args) => new Promise((resolve, reject) => wx[name](Object.assign({}, args, { success: resolve, fail: reject })));

Page({
  data: {
    tools: TOOLS, tool: 'compress', images: [], activeIndex: 0, active: null,
    options: cloneDefaults(), ratios: RATIOS, ratioIndex: 0, cropStyle: '', cropLabel: '',
    frameStyle: '', imageTransform: '', watermarkStyle: '', watermarkTiles: Array.from({ length: 12 }, (_, i) => i),
    sizePresets: SIZE_PRESETS, sizePresetIndex: 0,
    colors: ['#ffffff', '#202522', '#e05252', '#f2bd49', '#137d68', '#457bd5'],
    positions: [{ id: 'bottomRight', label: '右下角' }, { id: 'center', label: '居中' }, { id: 'tile', label: '平铺' }],
    layouts: [{ id: 'grid', label: '网格' }, { id: 'horizontal', label: '横向' }, { id: 'vertical', label: '纵向' }],
    gridPresets: [{ rows: 3, cols: 3, label: '九宫格' }, { rows: 2, cols: 2, label: '四宫格' }, { rows: 1, cols: 3, label: '横三格' }, { rows: 3, cols: 1, label: '竖三格' }],
    targetLabels: ['不限体积', '200 KB', '500 KB', '1 MB', '2 MB'], targetIndex: 0,
    results: [], busy: false, saving: false, sharing: false, progress: 0, progressLabel: '',
    error: '', resultSummary: '', showOriginal: false, canBatch: true, swapIndex: -1, localMode: false,
    collageStyle: '', collageCells: [], importing: false,
    importStatus: '', importProgress: 0, importLabel: '', importError: '', importCanRetry: false,
    pixelPresets: [{ value: 8, label: '细腻' }, { value: 24, label: '标准' }, { value: 48, label: '粗颗粒' }, { value: 80, label: '大色块' }],
    pixelPreviewReady: false, pixelPreviewBusy: false, pixelPreviewError: '', pixelPreviewStyle: '', pixelPreviewPath: '', pixelOriginal: false,
  },

  onLoad(query) {
    const tool = TOOLS.some((t) => t.id === query.tool) ? query.tool : 'compress';
    this.setTool(tool);
    if (query.demo === '1') this.loadPaths(['/images/sample.jpg']);
    else if (query.path) {
      try { this.loadPaths([decodeURIComponent(query.path)]); }
      catch (_) { this.showError(new Error('图片链接无效，请重新选择图片')); }
    }
  },
  onReady() {
    this._canvasReady = new Promise((resolve, reject) => {
      this.createSelectorQuery().select('#renderCanvas').fields({ node: true, size: true }).exec((nodes) => {
        if (nodes[0] && nodes[0].node) resolve(nodes[0].node);
        else reject(new Error('画布初始化失败，请重新打开页面'));
      });
    });
    this._canvasReady.catch(() => {});
    this.schedulePixelPreview();
  },
  onUnload() {
    this._gone = true;
    if (this._signal) this._signal.aborted = true;
    if (this._importSignal) this._importSignal.aborted = true;
    this._pendingImport = null;
    this.cancelPixelPreview();
    this.removePixelPreview(this._pixelPreviewPath);
    if (!this.data.busy && !(this.data.saving || this.data.sharing)) this.clearResults([]);
    if (!this.data.busy && !this._pixelRendering) this.cleanupWorkingCopies();
  },
  onResize() { this.measureFrame(); },
  locked() { return this.data.busy || this.data.importing || (this.data.saving || this.data.sharing) || this._gone; },
  clearResults(keepImages = this.data.images) {
    const keepPaths = new Set((keepImages || []).map((image) => image.path));
    const outputs = Array.from(new Map((this._retainedOutputs || []).concat(this.data.results).map((result) => [result.path, result])).values());
    this._retainedOutputs = outputs.filter((result) => keepPaths.has(result.path));
    this.cleanupResults(outputs.filter((result) => !keepPaths.has(result.path)));
    if (!this._gone) this.setData({ results: [], resultSummary: '' });
  },
  setTool(tool) {
    if (!TOOLS.some((item) => item.id === tool)) return;
    this.clearResults();
    this.cancelPixelPreview();
    const options = Object.assign({}, this.data.options, { tool, rotation: 0, flipX: false, flipY: false });
    if (tool === 'pixelate' && this.data.tool !== 'pixelate') Object.assign(options, { format: 'png', targetKB: 0 });
    if (tool === 'collage') Object.assign(options, { width: 1800, height: 1800 });
    else if (this.data.active) Object.assign(options, { width: this.data.active.width, height: this.data.active.height });
    this.setData({ tool, options, targetIndex: Math.max(0, [0, 200, 500, 1024, 2048].indexOf(options.targetKB)), sizePresetIndex: 0,
      results: [], error: '', imageTransform: '', ratioIndex: 0, pixelPreviewReady: false, pixelOriginal: false,
      canBatch: !['crop', 'grid'].includes(tool), swapIndex: -1 });
    wx.setNavigationBarTitle({ title: `${TOOLS.find((t) => t.id === tool).name} · LightPic Tool` });
    this.measureFrame(true);
    this.updateCollage();
    this.schedulePixelPreview();
  },
  switchTool(e) { if (!this.locked()) this.setTool(e.currentTarget.dataset.id); },
  async chooseImages() {
    if (this.data.busy || this.data.importing || (this.data.saving || this.data.sharing) || this._gone) return;
    const count = this.data.canBatch ? 9 - this.data.images.length : 1;
    if (count <= 0) { wx.showToast({ title: '一次最多处理 9 张图片', icon: 'none' }); return; }
    try {
      const paths = await media.chooseImages(count, { isActive: () => !this._gone });
      await this.loadPaths(paths, this.data.canBatch);
    } catch (err) { if (err.code !== 'CANCELLED') this.showError(err, '无法选择图片'); }
  },
  useDemo() { return this.loadPaths(['/images/sample.jpg']); },
  async loadPaths(paths, append = false) {
    if (this.data.busy || this.data.importing || (this.data.saving || this.data.sharing) || this._gone) return;
    this._pendingImport = { paths: Array.isArray(paths) ? paths.slice() : paths, append };
    return this.checkPendingImages();
  },
  async checkPendingImages() {
    if (this.data.busy || this.data.importing || (this.data.saving || this.data.sharing) || this._gone || !this._pendingImport) return;
    const pending = this._pendingImport;
    const signal = this._importSignal = { aborted: false };
    const checkActive = () => {
      if (this._gone || signal.aborted) throw Object.assign(new Error('检查已取消'), { code: 'CANCELLED' });
    };
    this.setData({ error: '', importing: true, importStatus: 'checking', importProgress: 0, importLabel: '读取待检查图片', importError: '', importCanRetry: false });
    try {
      if (!Array.isArray(pending.paths) || !pending.paths.length || pending.paths.length + (pending.append ? this.data.images.length : 0) > 9) throw new Error('请选择 1 至 9 张图片');
      if (!pending.added) {
        const added = [];
        for (let i = 0; i < pending.paths.length; i++) {
          checkActive();
          const source = await this.copyHistorySource(pending.paths[i]);
          checkActive();
          const info = await engine.getImageInfo(source);
          checkActive();
          added.push(Object.assign({}, info, { id: `${Date.now()}-${i}`, name: `图片 ${i + 1}`, sizeText: sizeText(info.size) }));
        }
        pending.added = added;
      }
      checkActive();
      this.setData({ importLabel: '正在检查图片' });
      const checkMode = await imageCheck.checkImages(pending.added, { signal, allowLocalProcessing: true, onProgress: (progress) => {
        if (!this._gone && !signal.aborted) this.setData({ importProgress: progress.total ? Math.round(progress.completed * 100 / progress.total) : 0, importLabel: progress.label || '正在检查图片' });
      } });
      checkActive();
      imageCheck.assertReady(pending.added, { allowLocalProcessing: true });
      const images = (pending.append ? this.data.images : []).concat(pending.added);
      const active = images[0];
      const options = Object.assign({}, this.data.options, { crop: null, rotation: 0, flipX: false, flipY: false });
      if (this.data.tool !== 'collage') Object.assign(options, { width: active.width, height: active.height });
      this._pendingImport = null;
      this.clearResults(images);
      this.setData({ images, active, activeIndex: 0, options, results: [], imageTransform: '', swapIndex: -1, pixelPreviewReady: false,
        importStatus: '', importError: '', importCanRetry: false, localMode: checkMode === 'local-mode' || (pending.append && this.data.localMode) });
      this.measureFrame(true);
      this.updateCollage();
      this.schedulePixelPreview();
    } catch (err) {
      if (!this._gone) {
        const message = signal.aborted || err.code === 'CANCELLED' ? '检查已取消，图片尚未导入' : (/[\u4e00-\u9fff]/.test(err.message || '') ? err.message : '图片读取失败，请选择 JPG 或 PNG 图片');
        this.setData({ importStatus: 'failed', importError: message, importCanRetry: true });
      }
    }
    finally {
      if (!this._gone) this.setData({ importing: false });
      else this.cleanupWorkingCopies();
    }
  },
  retryImport() { return this.checkPendingImages(); },
  cancelImport() {
    if (!this.data.importing || this._gone) return;
    if (this._importSignal) this._importSignal.aborted = true;
    this.setData({ importLabel: '正在取消检查' });
  },
  async copyHistorySource(path) {
    if (!wx.env || !path.startsWith(wx.env.USER_DATA_PATH + '/lightpic-history/')) return path;
    const fs = wx.getFileSystemManager();
    const extension = /\.png$/i.test(path) ? 'png' : 'jpg';
    const destination = `${wx.env.USER_DATA_PATH}/lightpic-working-${Date.now()}-${Math.random().toString(36).slice(2, 9)}.${extension}`;
    await new Promise((resolve, reject) => fs.copyFile({ srcPath: path, destPath: destination, success: resolve, fail: reject }));
    this._workingCopies = (this._workingCopies || []).concat(destination);
    return destination;
  },
  cleanupWorkingCopies() {
    if (!this._workingCopies) return;
    const fs = wx.getFileSystemManager();
    this._workingCopies.forEach((filePath) => fs.unlink({ filePath, fail() {} }));
    this._workingCopies = [];
  },
  selectImage(e) {
    if (this.locked()) return;
    const index = Number(e.currentTarget.dataset.index);
    if (!this.data.images[index]) return;
    this.clearResults();
    if (this.data.swapIndex >= 0) {
      const images = this.data.images.slice();
      [images[index], images[this.data.swapIndex]] = [images[this.data.swapIndex], images[index]];
      this.setData({ images, swapIndex: -1, active: images[index], activeIndex: index, results: [] });
      this.updateCollage();
    } else this.setData({ activeIndex: index, active: this.data.images[index], results: [] });
    this.setData({ pixelPreviewReady: false });
    this.updateImageTransform();
    this.measureFrame(true);
    this.schedulePixelPreview();
  },
  startSwap(e) {
    if (this.data.tool === 'collage' && !this.locked()) this.setData({ swapIndex: Number(e.currentTarget.dataset.index) });
  },
  moveImage(e) {
    const from = this.data.activeIndex;
    const to = from + Number(e.currentTarget.dataset.direction);
    if (to < 0 || to >= this.data.images.length || this.locked()) return;
    const images = this.data.images.slice();
    [images[from], images[to]] = [images[to], images[from]];
    this.clearResults();
    this.setData({ images, activeIndex: to, results: [] });
    this.updateCollage();
  },
  removeImage() {
    if (this.locked()) return;
    const images = this.data.images.filter((_, i) => i !== this.data.activeIndex);
    this.clearResults(images);
    this.setData({ images, activeIndex: 0, active: images[0] || null, results: [], swapIndex: -1, pixelPreviewReady: false });
    this.updateImageTransform();
    this.measureFrame(true);
    this.updateCollage();
    this.schedulePixelPreview();
  },
  updateOption(key, value) {
    if (this.locked()) return;
    this.clearResults();
    if (key === 'format' && value === 'png') this.setData({ targetIndex: 0, 'options.targetKB': 0 });
    this.setData({ [`options.${key}`]: value, results: [], error: '' });
    if (key === 'rotation' || key === 'flipX' || key === 'flipY') {
      this.updateImageTransform();
    }
    if (this.data.tool === 'watermark') this.updateWatermark();
    if (this.data.tool === 'collage') this.updateCollage();
    if (this.data.tool === 'pixelate') this.schedulePixelPreview();
  },
  updateImageTransform() {
    const o = this.data.options;
    const a = this.data.active;
    const fit = a && o.rotation % 180 ? Math.min(a.width / a.height, a.height / a.width) : 1;
    this.setData({ imageTransform: `transform:rotate(${o.rotation}deg) scale(${(o.flipX ? -1 : 1) * fit},${(o.flipY ? -1 : 1) * fit});` });
  },
  changeOption(e) {
    if (this.locked()) return;
    const key = e.currentTarget.dataset.key;
    let value = e.detail.value;
    if (['quality', 'targetKB', 'width', 'height', 'fontSize', 'opacity', 'angle', 'gap', 'columns', 'pixelSize'].includes(key)) value = Number(value);
    if (['width', 'height'].includes(key)) {
      if (!Number.isFinite(value) || value < 1) return;
      value = Math.min(4096, Math.round(value));
      if (this.data.options.keepRatio && this.data.active && this.data.tool !== 'collage') {
        const natural = geometry.rotatedDimensions(this.data.active.width, this.data.active.height, this.data.options.rotation);
        const ratio = natural.width / natural.height;
        const other = key === 'width' ? Math.max(1, Math.round(value / ratio)) : Math.max(1, Math.round(value * ratio));
        if (other > 4096) value = Math.max(1, Math.round(value * 4096 / other));
        this.setData({ [`options.${key === 'width' ? 'height' : 'width'}`]: Math.min(4096, other) });
      }
    }
    this.updateOption(key, value);
  },
  pickOption(e) {
    if (!this.locked()) this.updateOption(e.currentTarget.dataset.key, e.currentTarget.dataset.value);
  },
  setTarget(e) {
    if (this.locked()) return;
    const index = Number(e.detail.value);
    if (!Number.isInteger(index) || index < 0 || index >= this.data.targetLabels.length) return;
    this.setData({ targetIndex: index });
    this.updateOption('targetKB', [0, 200, 500, 1024, 2048][index]);
    if (index) this.updateOption('format', 'jpg');
  },
  setSizePreset(e) {
    if (this.locked()) return;
    const index = Number(e.detail.value);
    const preset = SIZE_PRESETS[index];
    const a = this.data.active;
    if (!a || !preset) return;
    this.clearResults();
    const natural = geometry.rotatedDimensions(a.width, a.height, this.data.options.rotation);
    let width = preset.width || natural.width; let height = preset.height || natural.height;
    if (preset.edge) {
      const factor = Math.min(1, preset.edge / Math.max(natural.width, natural.height));
      width = Math.round(natural.width * factor); height = Math.round(natural.height * factor);
    }
    this.setData({ sizePresetIndex: index, 'options.width': width, 'options.height': height,
      'options.keepRatio': !preset.width, results: [] });
  },
  setGrid(e) {
    if (this.locked()) return;
    this.clearResults();
    this.setData({ 'options.gridRows': Number(e.currentTarget.dataset.rows), 'options.gridCols': Number(e.currentTarget.dataset.cols), results: [] });
  },
  transform(e) {
    if (this.locked()) return;
    const key = e.currentTarget.dataset.key;
    if (key === 'rotation' && this.data.tool === 'resize') {
      this.setData({ 'options.width': this.data.options.height, 'options.height': this.data.options.width });
    }
    this.updateOption(key, key === 'rotation' ? (this.data.options.rotation + 90) % 360 : !this.data.options[key]);
  },
  measureFrame(reset = false) {
    if (!this.data.active) return;
    const source = this.data.active;
    const measurement = this._measurement = (this._measurement || 0) + 1;
    wx.nextTick(() => {
      if (this._gone) return;
      this.createSelectorQuery().select('.stage').boundingClientRect((rect) => {
        if (!rect || this._gone || this.data.active !== source || measurement !== this._measurement) return;
        const a = this.data.active;
        const scale = Math.min((rect.width - 32) / a.width, (rect.height - 32) / a.height);
        this._frame = { width: a.width * scale, height: a.height * scale, scale };
        this.setData({ frameStyle: `width:${this._frame.width}px;height:${this._frame.height}px;` });
        if (reset || !this._crop) this.resetCrop();
        else this.syncCrop();
        this.updateWatermark();
        this.updateCollage();
        this.updatePixelPreviewSize();
      }).exec();
    });
  },
  setRatio(e) { if (!this.locked()) { this.clearResults(); this.setData({ ratioIndex: Number(e.currentTarget.dataset.index), results: [] }); this.resetCrop(); } },
  resetCrop() {
    const a = this.data.active;
    if (!a) return;
    const ratio = RATIOS[this.data.ratioIndex].value;
    let width = a.width; let height = a.height;
    if (ratio) { if (width / height > ratio) width = height * ratio; else height = width / ratio; }
    this._crop = { x: (a.width - width) / 2, y: (a.height - height) / 2, width, height };
    this.syncCrop();
  },
  syncCrop() {
    if (!this._crop || !this._frame) return;
    const c = this._crop; const s = this._frame.scale;
    this.setData({ cropStyle: `left:${c.x * s}px;top:${c.y * s}px;width:${c.width * s}px;height:${c.height * s}px;`,
      cropLabel: `${Math.round(c.width)} × ${Math.round(c.height)}`, 'options.crop': Object.assign({}, c) });
  },
  cropStart(e) {
    if (this.locked() || !this._crop || !e.touches[0]) return;
    this.clearResults();
    const t = e.touches[0];
    this._drag = { x: t.clientX, y: t.clientY, crop: Object.assign({}, this._crop), corner: e.currentTarget.dataset.corner || '' };
    this.setData({ results: [] });
  },
  cropMove(e) {
    if (this.locked() || !this.data.active || !this._drag || !e.touches[0] || !this._frame) return;
    const d = this._drag; const a = this.data.active; const c = d.crop;
    const dx = (e.touches[0].clientX - d.x) / this._frame.scale;
    const dy = (e.touches[0].clientY - d.y) / this._frame.scale;
    const clamp = (v, low, high) => Math.max(low, Math.min(high, v));
    if (!d.corner) {
      this._crop = Object.assign({}, c, { x: clamp(c.x + dx, 0, a.width - c.width), y: clamp(c.y + dy, 0, a.height - c.height) });
    } else {
      const west = d.corner.includes('w'); const north = d.corner.includes('n');
      const anchorX = west ? c.x + c.width : c.x; const anchorY = north ? c.y + c.height : c.y;
      const maxW = west ? anchorX : a.width - anchorX; const maxH = north ? anchorY : a.height - anchorY;
      const min = Math.min(24 / this._frame.scale, maxW, maxH);
      let width = clamp(c.width + (west ? -dx : dx), min, maxW);
      let height = clamp(c.height + (north ? -dy : dy), min, maxH);
      const ratio = RATIOS[this.data.ratioIndex].value;
      if (ratio) {
        width = Math.max(width, height * ratio);
        width = Math.min(width, maxW, maxH * ratio); height = width / ratio;
      }
      this._crop = { x: west ? anchorX - width : anchorX, y: north ? anchorY - height : anchorY, width, height };
    }
    this.syncCrop();
  },
  cropEnd() { this._drag = null; },
  updateWatermark() {
    if (!this._frame || !this.data.active) return;
    const o = this.data.options;
    this.setData({ watermarkStyle: `font-size:${Math.max(3, o.fontSize * this._frame.scale)}px;color:${o.color};opacity:${o.opacity / 100};transform:rotate(${o.angle}deg);` });
  },
  updateCollage() {
    const o = this.data.options; const n = this.data.images.length;
    if (this.data.tool !== 'collage' || n < 2) return;
    const plan = geometry.collagePlan(n, o);
    const windowWidth = wx.getWindowInfo ? wx.getWindowInfo().windowWidth : wx.getSystemInfoSync().windowWidth;
    const maxW = Math.min(696, windowWidth - 64);
    const maxH = windowWidth >= 600 ? 388 : windowWidth <= 350 ? 218 : 268;
    const scale = Math.min(maxW / plan.width, maxH / plan.height);
    this.setData({ collageStyle: `background:${o.background};width:${plan.width * scale}px;height:${plan.height * scale}px;`,
      collageCells: this.data.images.map((img, i) => Object.assign({}, img, { style: `left:${plan.cells[i].x * scale}px;top:${plan.cells[i].y * scale}px;width:${plan.cells[i].width * scale}px;height:${plan.cells[i].height * scale}px;` })) });
  },
  cancelPixelPreview() {
    clearTimeout(this._pixelTimer);
    this._pixelVersion = (this._pixelVersion || 0) + 1;
    if (this._pixelSignal) this._pixelSignal.aborted = true;
  },
  schedulePixelPreview() {
    this.cancelPixelPreview();
    if (this._gone || this.data.tool !== 'pixelate' || !this.data.active) return;
    this.setData({ pixelPreviewBusy: true, pixelPreviewError: '', pixelOriginal: false });
    this._pixelTimer = setTimeout(() => this.renderPixelPreview(), 100);
  },
  async renderPixelPreview() {
    if (this._pixelRendering || this._gone || this.data.tool !== 'pixelate' || !this.data.active) return;
    if (this._pixelExportPending) {
      this.setData({ pixelPreviewBusy: false, pixelPreviewError: '上次预览仍在完成，请稍后重试或直接生成图片' });
      return;
    }
    this._pixelRendering = true;
    const version = this._pixelVersion;
    const signal = { aborted: false };
    this._pixelSignal = signal;
    try {
      const canvas = await new Promise((resolve, reject) => {
        this.createSelectorQuery().select('#pixelCanvas').fields({ node: true }).exec((nodes) => {
          if (nodes[0] && nodes[0].node) resolve(nodes[0].node);
          else reject(new Error('像素预览尚未就绪，请重试'));
        });
      });
      const options = Object.assign({}, this.data.options, { signal });
      const dimensions = await engine.renderPixelatedPreview(canvas, this.data.active, options, 720);
      if (signal.aborted || this._gone || version !== this._pixelVersion) return;
      const preview = await this.exportPixelPreview(canvas, dimensions);
      if (!this._gone && version === this._pixelVersion && this.data.tool === 'pixelate') {
        this._pixelDimensions = dimensions;
        this.updatePixelPreviewSize();
        const previousPath = this._pixelPreviewPath;
        this._pixelPreviewPath = preview.tempFilePath;
        this.setData({ pixelPreviewPath: preview.tempFilePath, pixelPreviewReady: true, pixelPreviewBusy: false });
        this.removePixelPreview(previousPath);
      } else this.removePixelPreview(preview.tempFilePath);
    } catch (err) {
      if (!this._gone && version === this._pixelVersion && !signal.aborted) {
        this.setData({ pixelPreviewReady: false, pixelPreviewBusy: false, pixelPreviewError: err.message || '预览失败，可重试或直接生成图片' });
      }
    } finally {
      this._pixelRendering = false;
      if (this._gone) { if (!this.data.busy) this.cleanupWorkingCopies(); }
      else if (version !== this._pixelVersion && this.data.tool === 'pixelate' && this.data.active) this.schedulePixelPreview();
    }
  },
  exportPixelPreview(canvas, dimensions) {
    return new Promise((resolve, reject) => {
      let settled = false;
      // A timeout cannot cancel the native export; keep its canvas locked until its callback.
      this._pixelExportPending = true;
      const timer = setTimeout(() => { settled = true; reject(new Error('预览超时，请重试')); }, 15000);
      const fail = (error) => {
        this._pixelExportPending = false;
        if (!settled) { settled = true; clearTimeout(timer); reject(error); }
      };
      try {
        wx.canvasToTempFilePath({
          canvas, fileType: 'png', width: dimensions.width, height: dimensions.height,
          destWidth: dimensions.width, destHeight: dimensions.height,
          success: (result) => {
            this._pixelExportPending = false;
            if (settled) { this.removePixelPreview(result.tempFilePath); return; }
            settled = true; clearTimeout(timer); resolve(result);
          },
          fail,
        });
      } catch (error) { fail(error); }
    });
  },
  removePixelPreview(path) {
    if (path) wx.getFileSystemManager().unlink({ filePath: path, fail() {} });
  },
  updatePixelPreviewSize() {
    if (!this._pixelDimensions || !this._frame) return;
    const d = this._pixelDimensions;
    const scale = Math.min(this._frame.width / d.width, this._frame.height / d.height);
    this.setData({ pixelPreviewStyle: `width:${d.width * scale}px;height:${d.height * scale}px;` });
  },
  pixelCompareStart() { this.setData({ pixelOriginal: true }); },
  pixelCompareEnd() { this.setData({ pixelOriginal: false }); },
  async resetOptions() {
    if (this.locked()) return;
    const answer = await wxCall('showModal', { title: '重置处理参数？', content: '已选择的图片会保留。', confirmText: '重置' });
    if (!answer.confirm || this.locked()) return;
    const options = cloneDefaults();
    if (this.data.tool === 'pixelate') options.format = 'png';
    this.setData({ options, targetIndex: 0, sizePresetIndex: 0 });
    this.setTool(this.data.tool);
  },
  async process() {
    if (this.data.busy || this.data.importing || (this.data.saving || this.data.sharing) || this._gone || !this.data.images.length) return;
    if (this.data.tool === 'collage' && this.data.images.length < 2) { wx.showToast({ title: '请至少选择 2 张图片', icon: 'none' }); return; }
    if (this.data.tool === 'watermark' && !this.data.options.watermarkText.trim()) { this.setData({ error: '请填写水印文字' }); return; }
    const tool = this.data.tool;
    const images = ['crop', 'grid'].includes(tool) ? [this.data.active] : this.data.images.slice();
    try { imageCheck.assertReady(images, { allowLocalProcessing: true }); }
    catch (err) {
      this._pendingImport = { paths: this.data.images.map((image) => image.path), added: this.data.images.slice(), append: false };
      this.setData({ importStatus: 'failed', importError: err.message || '请重新检查图片', importCanRetry: true });
      return;
    }
    this._signal = { aborted: false };
    const options = Object.assign({}, this.data.options, { tool, signal: this._signal });
    this.clearResults();
    this.setData({ busy: true, error: '', results: [], progress: 0, progressLabel: '准备图片' });
    let outputs = [];
    let accepted = false;
    let failure = '';
    let localText = false;
    try {
      if (tool === 'watermark') {
        this.setData({ progressLabel: '正在检查水印文字' });
        localText = await imageCheck.checkText(options.watermarkText, { signal: this._signal, allowLocalProcessing: true }) === 'local-mode';
      }
      if (this._gone || this._signal.aborted) return;
      imageCheck.assertReady(images, { allowLocalProcessing: true });
      this.setData({ progressLabel: '准备图片' });
      const canvas = await this._canvasReady;
      if (this._gone || this._signal.aborted) return;
      try {
        outputs = await engine.processImages(canvas, images, options, (p) => {
          if (!this._gone) this.setData({ progress: Math.round(p.completed / p.total * 100), progressLabel: p.label || '处理中' });
        });
      } catch (err) {
        outputs = err.partialResults || [];
        if (!outputs.length || this._signal.aborted) throw err;
        failure = '部分图片处理失败，已通过检查的图片仍可保存。';
      }
      if (this._gone || this._signal.aborted) return;
      this.setData({ progress: 0, progressLabel: '正在检查处理结果' });
      const checkMode = await imageCheck.checkImages(outputs, { signal: this._signal, allowLocalProcessing: true, sources: images, localText, onProgress: (p) => {
        if (!this._gone && !this._signal.aborted) this.setData({ progress: p.total ? Math.round(p.completed * 100 / p.total) : 0, progressLabel: `检查处理结果：${p.label || '检查中'}` });
      } });
      if (this._gone || this._signal.aborted) return;
      imageCheck.assertReady(outputs, { allowLocalProcessing: true });
      const localMode = checkMode === 'local-mode';
      const results = outputs;
      const bytes = results.reduce((sum, r) => sum + r.size, 0);
      const original = images.reduce((sum, r) => sum + r.size, 0);
      const change = original ? Math.round((1 - bytes / original) * 100) : 0;
      const summary = `${results.length} 张 · ${sizeText(bytes)}${this.data.tool === 'compress' ? (change >= 0 ? ` · 减少 ${change}%` : ` · 增加 ${Math.abs(change)}%`) : ''}`;
      accepted = true;
      this.setData({ results: results.map((r, i) => Object.assign({}, r, { id: i, sizeText: sizeText(r.size), formatText: r.format.toUpperCase() })), resultSummary: summary, showOriginal: false, localMode,
        error: failure });
      try {
        imageCheck.assertReady(results);
        const saved = await history.addHistory(results, this.data.tool);
        if (!this._gone && saved.length < results.length) this.setData({ error: '部分结果超过历史容量，请及时保存到相册。' });
      }
      catch (err) { if (!this._gone) this.setData({ error: '结果已生成，但历史存储空间不足。请先保存到相册。' }); }
      if (!this._gone) wx.pageScrollTo({ selector: '#results', duration: 250 });
    } catch (err) {
      if (!this._gone) {
        if (this._signal.aborted || err.code === 'CANCELLED') this.setData({ error: '处理已取消，未完成的结果未保留' });
        else this.showError(outputs.length ? new Error((err.message || '处理结果未通过检查') + '，请重新生成') : err, '处理失败，请重新生成');
      }
    } finally {
      if (!accepted) this.cleanupResults(outputs);
      if (!this._gone) this.setData(Object.assign({ busy: false }, this._signal.aborted && !accepted ? { error: '处理已取消，未完成的结果未保留' } : {}));
      else { this.clearResults([]); this.cleanupWorkingCopies(); }
    }
  },
  cancelProcess() { if (this._signal) this._signal.aborted = true; this.setData({ progressLabel: '正在取消' }); },
  cleanupResults(results) {
    for (const result of results || []) {
      if (result.path) wx.getFileSystemManager().unlink({ filePath: result.path, fail() {} });
    }
  },
  previewResult(e) { const index = Number(e.currentTarget.dataset.index || 0); wx.previewImage({ current: this.data.results[index].path, urls: this.data.results.map((r) => r.path), showmenu: false }); },
  compareStart() { this.setData({ showOriginal: true }); },
  compareEnd() { this.setData({ showOriginal: false }); },
  async shareResult(e) {
    if (this.locked()) return;
    const result = this.data.results[Number(e.currentTarget.dataset.index)];
    if (!result) return;
    this.setData({ sharing: true, error: '' });
    try {
      await media.shareImage(result, { isActive: () => !this._gone, assertReady: imageCheck.assertReady,
        onLocalMode: () => this.setData({ localMode: true }) });
    } catch (error) {
      if (error.code !== 'CANCELLED') this.showError(error, '无法分享图片，请重试');
    } finally {
      if (!this._gone) this.setData({ sharing: false });
      else this.clearResults([]);
    }
  },
  async saveResults(e) {
    if ((this.data.saving || this.data.sharing) || this.data.busy || this.data.importing || this._gone || !this.data.results.length) return;
    this.setData({ saving: true, error: '' });
    let saved = 0;
    try {
      const index = e.currentTarget.dataset.index;
      const results = index === undefined ? this.data.results : [this.data.results[index]];
      await media.saveImages(results, { isActive: () => !this._gone,
        assertReady: imageCheck.assertReady, onLocalMode: () => this.setData({ localMode: true }), onSaved: (count) => { saved = count; } });
      if (!this._gone) wx.showToast({ title: `已保存 ${saved} 张`, icon: 'success' });
    } catch (err) {
      if (this._gone) return;
      if (err && err.mediaAccess) {
        if (err.code !== 'CANCELLED') this.showError(new Error(`已保存 ${saved} 张。${err.message}`));
      } else if (err && err.code) {
        this.cleanupResults(this.data.results);
        this.setData({ results: [], resultSummary: '', error: (err.message || '结果需要重新检查') + '，请重新生成' });
      } else this.showError(err, `已保存 ${saved} 张，其余未保存，请检查相册权限`);
    }
    finally { if (!this._gone) this.setData({ saving: false }); else this.clearResults([]); }
  },
  reuseResult(e) {
    const index = Number(e.currentTarget.dataset.index || 0);
    this.loadPaths([this.data.results[index].path]);
    wx.pageScrollTo({ scrollTop: 0, duration: 200 });
  },
  showError(err, fallback) {
    if (this._gone) return;
    const message = err.message || '';
    this.setData({ error: /[\u4e00-\u9fff]/.test(message) ? message : fallback }, () => {
      if (!this._gone) wx.pageScrollTo({ selector: '.error-message', duration: 200 });
    });
  },
  noop() {},
});
