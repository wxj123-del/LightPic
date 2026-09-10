const { listHistory, removeHistory, clearHistory } = require('../../utils/history');
const safety = require('../../utils/content-safety');
const engine = require('../../utils/image-engine');

function showFailure(error, fallback) {
  wx.showToast({ title: error.message || fallback, icon: 'none' });
}

function saveToAlbum(path) {
  return new Promise((resolve, reject) => {
    wx.saveImageToPhotosAlbum({ filePath: path, success: resolve, fail: reject });
  });
}

Page({
  data: { entries: [], totalSize: '0 KB', loading: true, busy: false, checking: false, checkLabel: '', checkError: '' },
  onShow() { this.refresh(); },
  onUnload() { this._gone = true; if (this._checkSignal) this._checkSignal.aborted = true; },
  async refresh() {
    try {
      const entries = await listHistory();
      if (this._gone) return;
      const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      const totalSize = bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.round(bytes / 1024) + ' KB';
      this.setData({ entries, totalSize });
    } catch (error) { if (!this._gone) showFailure(error, '读取历史失败，请稍后重试'); }
    finally { if (!this._gone) this.setData({ loading: false }); }
  },
  preview(event) {
    wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.entries.map((entry) => entry.path) });
  },
  edit(event) {
    if (this.data.busy) return;
    wx.navigateTo({ url: '/pages/editor/index?tool=compress&path=' + encodeURIComponent(event.currentTarget.dataset.path) });
  },
  async save(event) {
    if (this.data.busy) return;
    this._checkSignal = { aborted: false };
    this.setData({ busy: true, checking: true, checkLabel: '正在检测内容', checkError: '' });
    try {
      const path = event.currentTarget.dataset.path;
      if (!this.data.entries.some((entry) => entry.path === path)) throw new Error('图片记录不存在，请刷新后重试');
      const image = await engine.getImageInfo(path);
      await safety.checkImages([image], { signal: this._checkSignal, onProgress: ({ label }) => {
        if (!this._gone) this.setData({ checkLabel: label });
      } });
      if (this._gone || this._checkSignal.aborted) return;
      safety.assertApproved([image]);
      this.setData({ checking: false });
      await saveToAlbum(path);
      if (this._gone) return;
      wx.showToast({ title: '已保存到相册', icon: 'success' });
    } catch (error) {
      if (this._gone) return;
      if (error.code === 'CANCELLED') return;
      if (/auth deny|authorize|auth denied|permission|scope\.writePhotosAlbum/i.test(error.errMsg || '')) {
        wx.showModal({
          title: '需要相册权限', content: '开启相册权限后，可以将图片保存到手机相册。', confirmText: '去设置',
          success: (result) => { if (result.confirm) wx.openSetting({}); },
        });
      } else if (!/cancel/i.test(error.errMsg || '')) this.setData({ checkError: error.message || '保存失败，请重试' });
    } finally { if (!this._gone) this.setData({ busy: false, checking: false }); }
  },
  cancelCheck() { if (this._checkSignal) this._checkSignal.aborted = true; },
  remove(event) {
    if (this.data.busy) return;
    const id = event.currentTarget.dataset.id;
    wx.showModal({
      title: '删除这条记录？', content: '同时清理这份本地结果，已保存到相册的图片不受影响。', confirmText: '删除', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy || this._gone) return;
        this.setData({ busy: true });
        try {
          await removeHistory(id);
          await this.refresh();
          if (!this._gone) wx.showToast({ title: '已删除', icon: 'success' });
        } catch (error) { if (!this._gone) showFailure(error, '删除失败，请重试'); }
        finally { if (!this._gone) this.setData({ busy: false }); }
      },
    });
  },
  clear() {
    if (this.data.busy || !this.data.entries.length) return;
    wx.showModal({
      title: '清空所有处理记录？', content: '将清理 ' + this.data.entries.length + ' 份本地结果，已保存到相册的图片不受影响。', confirmText: '清空', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy || this._gone) return;
        this.setData({ busy: true });
        try {
          await clearHistory();
          await this.refresh();
          if (!this._gone) wx.showToast({ title: '已清空', icon: 'success' });
        } catch (error) { if (!this._gone) showFailure(error, '清空失败，请重试'); }
        finally { if (!this._gone) this.setData({ busy: false }); }
      },
    });
  },
  startEditing() { wx.navigateTo({ url: '/pages/editor/index?tool=compress' }); },
});
