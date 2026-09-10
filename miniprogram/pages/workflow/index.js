const engine = require('../../utils/image-engine');
const store = require('../../utils/workflow-presets');
const history = require('../../utils/history');

const clone = (value) => JSON.parse(JSON.stringify(value));
const sizeText = (bytes) => bytes >= 1048576 ? `${(bytes / 1048576).toFixed(2)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
const wxCall = (method, args = {}) => new Promise((resolve, reject) => wx[method](Object.assign({}, args, { success: resolve, fail: reject })));
const NUMERIC = ['edge', 'width', 'height', 'quality', 'targetKB', 'fontSize', 'opacity', 'angle'];
const POSITIONS = ['bottomRight', 'center', 'tile'];

function normalizeInactive(config) {
  const normalized = Object.assign({}, config);
  const inactive = config.resizeMode === 'original' ? ['edge', 'width', 'height', 'fit']
    : config.resizeMode === 'longEdge' ? ['width', 'height', 'fit'] : ['edge'];
  if (!config.watermarkEnabled) inactive.push('watermarkText', 'fontSize', 'color', 'opacity', 'watermarkPosition', 'angle');
  if (config.format === 'png') { inactive.push('quality'); normalized.targetKB = 0; }
  for (const key of inactive) {
    try { store.validateConfig({ [key]: normalized[key] }); }
    catch (_) { normalized[key] = store.DEFAULT_CONFIG[key]; }
  }
  return normalized;
}

Page({
  data: {
    mode: 'batch', images: [], activeIndex: 0, presets: [], presetIndex: 0, presetName: '', customPreset: false, dirty: false,
    config: clone(store.DEFAULT_CONFIG), variants: [], variantViews: [], selectedCount: 0, outputCount: 0,
    draft: null, draftIndex: -1, draftError: '', error: '', results: [], resultSummary: '',
    busy: false, importing: false, saving: false, progress: 0, progressLabel: '',
    colors: ['#ffffff', '#202522', '#e05252', '#f2bd49', '#137d68', '#457bd5'],
    positionNames: ['右下角', '居中', '平铺'], positionIds: POSITIONS,
  },
  onLoad(query = {}) {
    const mode = query.mode === 'variants' ? 'variants' : 'batch';
    try {
      const presets = store.listPresets();
      this.setData({ mode, presets, variants: store.listVariants(), config: clone(presets[0].config), presetName: presets[0].name });
    } catch (err) { this.showError(err, '读取处理设置失败'); }
    this.updateCounts();
    wx.setNavigationBarTitle({ title: mode === 'batch' ? '批量处理预设' : '一图多规格' });
    if (query.demo === '1') this.loadPaths(['/images/sample.jpg']);
  },
  onReady() {
    this._canvasReady = new Promise((resolve, reject) => {
      this.createSelectorQuery().select('#workflowCanvas').fields({ node: true }).exec((nodes) => {
        if (nodes[0] && nodes[0].node) resolve(nodes[0].node);
        else reject(new Error('画布未就绪，请重新打开页面'));
      });
    });
    this._canvasReady.catch(() => {});
  },
  onUnload() {
    this._gone = true;
    if (this._signal) this._signal.aborted = true;
    if (!this.data.busy && !this.data.saving) this.cleanupResults(this.data.results);
  },
  locked() { return this.data.busy || this.data.importing || this.data.saving; },
  updateCounts() {
    const selectedCount = this.data.variants.filter((item) => item.selected).length;
    const variantViews = this.data.variants.map((item) => {
      const scale = 54 / Math.max(item.width, item.height);
      return Object.assign({}, item, { previewStyle: `width:${item.width * scale}px;height:${item.height * scale}px;background:${item.background};` });
    });
    this.setData({ selectedCount, variantViews, outputCount: this.data.images.length * (this.data.mode === 'batch' ? 1 : selectedCount) });
  },
  invalidate() {
    this.cleanupResults(this.data.results);
    this.setData({ results: [], resultSummary: '', error: '' });
    this.updateCounts();
  },
  cleanupResults(results) {
    for (const result of results || []) {
      if (result.path) wx.getFileSystemManager().unlink({ filePath: result.path, fail() {} });
    }
  },
  switchMode(e) {
    if (this.locked()) return;
    const mode = e.currentTarget.dataset.mode;
    if (!['batch', 'variants'].includes(mode)) return;
    this.setData({ mode }); this.invalidate();
    wx.setNavigationBarTitle({ title: mode === 'batch' ? '批量处理预设' : '一图多规格' });
  },
  async chooseImages() {
    if (this.locked()) return;
    const count = 9 - this.data.images.length;
    if (count <= 0) { wx.showToast({ title: '一次最多选择 9 张', icon: 'none' }); return; }
    try {
      const result = await wxCall('chooseMedia', { count, mediaType: ['image'], sizeType: ['original'], sourceType: ['album', 'camera'] });
      await this.loadPaths(result.tempFiles.map((file) => file.tempFilePath), true);
    } catch (err) { if (!/cancel/i.test(err.errMsg || '')) this.showError(err, '选择图片失败'); }
  },
  useDemo() { return this.loadPaths(['/images/sample.jpg']); },
  async loadPaths(paths, append = false) {
    if (this.locked()) return;
    this.setData({ importing: true, error: '' });
    try {
      const images = append ? this.data.images.slice() : [];
      if (!Array.isArray(paths) || !paths.length || images.length + paths.length > 9) throw new Error('请选择 1 至 9 张图片');
      for (const path of paths) {
        const info = await engine.getImageInfo(path);
        if (info.width * info.height > 64000000) throw new Error('原图超过 6400 万像素，请先降低分辨率');
        this._sourceSequence = (this._sourceSequence || 0) + 1;
        images.push(Object.assign({}, info, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`, name: `图片 ${this._sourceSequence}`, sizeText: sizeText(info.size) }));
      }
      if (this._gone) return;
      this.setData({ images, activeIndex: 0 }); this.invalidate();
    } catch (err) { this.showError(err, '读取图片失败，请选择 JPG 或 PNG'); }
    finally { if (!this._gone) this.setData({ importing: false }); }
  },
  selectImage(e) { if (!this.locked()) this.setData({ activeIndex: Number(e.currentTarget.dataset.index) }); },
  removeImage(e) {
    if (this.locked()) return;
    const index = Number(e.currentTarget.dataset.index);
    this.setData({ images: this.data.images.filter((_, i) => i !== index), activeIndex: 0 }); this.invalidate();
  },
  previewSource(e) { wx.previewImage({ current: this.data.images[Number(e.currentTarget.dataset.index)].path, urls: this.data.images.map((item) => item.path) }); },
  choosePreset(e) {
    if (this.locked()) return;
    const presetIndex = Number(e.detail.value); const preset = this.data.presets[presetIndex];
    if (!preset) return;
    this.setData({ presetIndex, presetName: preset.name, config: clone(preset.config), customPreset: !preset.builtin, dirty: false });
    this.invalidate();
  },
  changeConfig(e) {
    if (this.locked()) return;
    const { key, scope } = e.currentTarget.dataset;
    if (!Object.prototype.hasOwnProperty.call(store.DEFAULT_CONFIG, key)) return;
    const target = scope === 'draft' ? 'draft' : 'config';
    let value = e.currentTarget.dataset.value;
    if (value === undefined) value = e.detail.value;
    if (key === 'watermarkPosition' && e.currentTarget.dataset.picker) value = POSITIONS[Number(value)];
    if (NUMERIC.includes(key)) value = value === '' ? '' : Number(value);
    this.setData({ [`${target}.${key}`]: value });
    if (key === 'format' && value === 'png') this.setData({ [`${target}.targetKB`]: 0 });
    if (['resizeMode', 'watermarkEnabled', 'format'].includes(key)) this.setData({ [target]: normalizeInactive(this.data[target]) });
    if (target === 'config') { this.setData({ dirty: true }); this.invalidate(); }
    else this.setData({ draftError: '' });
  },
  async savePreset(e = { currentTarget: { dataset: {} } }) {
    if (this.locked()) return;
    try {
      const config = store.validateConfig(this.data.config);
      const current = this.data.presets[this.data.presetIndex];
      const copy = !!e.currentTarget.dataset.copy;
      const answer = await wxCall('showModal', { title: copy || current.builtin ? '另存处理预设' : '保存处理预设', editable: true,
        placeholderText: '预设名称（最多 24 字）', content: current.builtin ? '' : current.name, confirmText: '保存' });
      if (!answer.confirm || this._gone || this.locked()) return;
      const saved = store.savePreset({ id: !copy && !current.builtin ? current.id : undefined, name: answer.content, config });
      const presets = store.listPresets(); const presetIndex = presets.findIndex((item) => item.id === saved.id);
      this.setData({ presets, presetIndex, presetName: saved.name, customPreset: true, dirty: false, config: clone(saved.config), error: '' });
      wx.showToast({ title: '预设已保存', icon: 'success' });
    } catch (err) { this.showError(err, '保存预设失败'); }
  },
  async deletePreset() {
    if (this.locked() || !this.data.customPreset) return;
    const preset = this.data.presets[this.data.presetIndex];
    try {
      const answer = await wxCall('showModal', { title: '删除这个预设？', content: preset.name, confirmText: '删除', confirmColor: '#c94e4e' });
      if (!answer.confirm || this._gone || this.locked()) return;
      store.deletePreset(preset.id);
      this.setData({ presets: store.listPresets() }); this.choosePreset({ detail: { value: 0 } });
    } catch (err) { this.showError(err, '删除预设失败'); }
  },
  persistVariants(variants) {
    try {
      const saved = store.saveVariants(variants);
      this.setData({ variants: saved }); this.invalidate(); return true;
    } catch (err) {
      this.setData({ variantViews: [] }, () => { if (!this._gone) this.updateCounts(); });
      this.showError(err, '保存规格失败'); return false;
    }
  },
  toggleVariants(e) {
    if (this.locked()) return;
    const selected = new Set(e.detail.value);
    this.persistVariants(this.data.variants.map((item) => Object.assign({}, item, { selected: selected.has(item.id) })));
  },
  editVariant(e) {
    if (this.locked()) return;
    const index = Number(e.currentTarget.dataset.index);
    this.setData({ draft: clone(this.data.variants[index]), draftIndex: index, draftError: '' });
  },
  addVariant() {
    if (this.locked()) return;
    if (this.data.variants.length >= 6) { this.showError(new Error('最多保留 6 个规格')); return; }
    this.setData({ draft: Object.assign({}, clone(store.DEFAULT_CONFIG), { id: `variant-${Date.now()}`, name: '', resizeMode: 'exact', selected: true }), draftIndex: -1, draftError: '' });
  },
  changeDraftName(e) { this.setData({ 'draft.name': e.detail.value, draftError: '' }); },
  closeDraft() { this.setData({ draft: null, draftError: '' }); },
  saveVariant() {
    if (this.locked() || !this.data.draft) return;
    try {
      const draft = this.data.draft;
      const config = store.validateConfig(Object.assign({}, draft, { resizeMode: 'exact' }));
      const variant = Object.assign({}, config, { id: draft.id, name: draft.name, selected: draft.selected });
      const variants = this.data.variants.slice();
      if (this.data.draftIndex < 0) variants.push(variant); else variants[this.data.draftIndex] = variant;
      const saved = store.saveVariants(variants);
      this.setData({ variants: saved, draft: null, draftError: '' }); this.invalidate();
    } catch (err) { this.setData({ draftError: err.message || '规格无效' }); }
  },
  async deleteVariant(e) {
    if (this.locked()) return;
    if (this.data.variants.length <= 1) { this.showError(new Error('至少保留一个规格')); return; }
    const id = e.currentTarget.dataset.id;
    try {
      const answer = await wxCall('showModal', { title: '删除这个规格？', confirmText: '删除', confirmColor: '#c94e4e' });
      if (answer.confirm && !this._gone && !this.locked()) this.persistVariants(this.data.variants.filter((item) => item.id !== id));
    } catch (err) { this.showError(err, '删除规格失败'); }
  },
  async process() {
    if (this.locked() || this.data.draft) return;
    if (!this.data.images.length) { this.showError(new Error('请先选择图片')); return; }
    let variants;
    try {
      variants = this.data.mode === 'batch' ? [Object.assign({}, store.validateConfig(this.data.config), { id: 'batch', name: this.data.presetName })]
        : this.data.variants.filter((item) => item.selected).map((item) => Object.assign({}, store.validateConfig(item), { id: item.id, name: item.name }));
      if (!variants.length) throw new Error('请至少选择一个输出规格');
    } catch (err) { this.showError(err, '处理参数无效'); return; }
    this.invalidate();
    this._signal = { aborted: false };
    this.setData({ busy: true, progress: 0, progressLabel: '准备图片', error: '' });
    let outputs = [];
    let failure = '';
    try {
      if (!this._canvasReady) throw new Error('画布未就绪，请稍后重试');
      outputs = await engine.processWorkflow(await this._canvasReady, this.data.images, variants, (progress) => {
        if (!this._gone) this.setData({ progress: Math.round(progress.completed * 100 / progress.total), progressLabel: progress.label });
      }, { signal: this._signal });
    } catch (err) {
      outputs = err.partialResults || [];
      failure = this._signal.aborted ? '处理已取消' : (err.message || '处理失败，请重试');
    }
    try {
      if (this._gone) { this.cleanupResults(outputs); return; }
      const results = outputs.map((item, index) => Object.assign({}, item, { id: index, sizeText: sizeText(item.size), formatText: item.format.toUpperCase() }));
      const unmet = results.filter((item) => item.targetMet === false).length;
      this.setData({ results, resultSummary: `${results.length} 张 · ${sizeText(results.reduce((sum, item) => sum + item.size, 0))}${unmet ? ` · ${unmet} 张超出体积` : ''}`,
        error: failure ? `${failure}${results.length ? `，已完成的 ${results.length} 张仍可保存` : ''}` : '' });
      if (results.length) {
        try {
          const saved = await history.addHistory(results, this.data.mode);
          if (!this._gone && saved.length < results.length) this.setData({ error: [failure, `历史仅保留本次 ${saved.length}/${results.length} 张，请及时保存结果`].filter(Boolean).join('；') });
        } catch (_) { if (!this._gone) this.setData({ error: [failure, '历史保存失败，生成结果仍可保存到相册'].filter(Boolean).join('；') }); }
        if (!this._gone) wx.pageScrollTo({ selector: '#workflowResults', duration: 200 });
      }
    } finally {
      if (!this._gone) this.setData({ busy: false });
      else this.cleanupResults(outputs);
    }
  },
  cancelProcess() { if (this._signal) this._signal.aborted = true; this.setData({ progressLabel: '正在取消' }); },
  previewResult(e) { wx.previewImage({ current: this.data.results[Number(e.currentTarget.dataset.index)].path, urls: this.data.results.map((item) => item.path) }); },
  async saveResults(e) {
    if (this.locked() || !this.data.results.length) return;
    this.setData({ saving: true, error: '' });
    let saved = 0;
    try {
      const setting = await wxCall('getSetting');
      if (setting.authSetting['scope.writePhotosAlbum'] === false) {
        const answer = await wxCall('showModal', { title: '需要相册权限', content: '开启后可保存处理结果。', confirmText: '去设置' });
        if (!answer.confirm) return;
        const opened = await wxCall('openSetting');
        if (!opened.authSetting['scope.writePhotosAlbum']) return;
      }
      const index = e.currentTarget.dataset.index;
      const results = index === undefined ? this.data.results : [this.data.results[Number(index)]];
      for (const result of results) {
        if (this._gone) break;
        await wxCall('saveImageToPhotosAlbum', { filePath: result.path }); saved += 1;
      }
      if (!this._gone) wx.showToast({ title: `已保存 ${saved} 张`, icon: 'success' });
    } catch (err) { this.showError(new Error(`已保存 ${saved} 张，其余未保存，请检查相册权限或重试`)); }
    finally {
      if (!this._gone) this.setData({ saving: false });
      else this.cleanupResults(this.data.results);
    }
  },
  openHistory() { if (!this.locked()) wx.navigateTo({ url: '/pages/history/index' }); },
  showError(err, fallback = '操作失败，请重试') { if (!this._gone) this.setData({ error: err && err.message || fallback }); },
  noop() {},
});
