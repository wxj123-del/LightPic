const { listHistory, removeHistory, clearHistory } = require('../../utils/history');

function showFailure(error, fallback) {
  wx.showToast({ title: error.message || fallback, icon: 'none' });
}

function saveToAlbum(path) {
  return new Promise((resolve, reject) => {
    wx.saveImageToPhotosAlbum({ filePath: path, success: resolve, fail: reject });
  });
}

Page({
  data: { entries: [], totalSize: '0 KB', loading: true, busy: false },
  onShow() { this.refresh(); },
  async refresh() {
    try {
      const entries = await listHistory();
      const bytes = entries.reduce((sum, entry) => sum + entry.size, 0);
      const totalSize = bytes >= 1024 * 1024 ? (bytes / 1024 / 1024).toFixed(1) + ' MB' : Math.round(bytes / 1024) + ' KB';
      this.setData({ entries, totalSize });
    } catch (error) { showFailure(error, '读取历史失败，请稍后重试'); }
    finally { this.setData({ loading: false }); }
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
    this.setData({ busy: true });
    try {
      await saveToAlbum(event.currentTarget.dataset.path);
      wx.showToast({ title: '已保存到相册', icon: 'success' });
    } catch (error) {
      if (/auth deny|authorize|auth denied|permission|scope\.writePhotosAlbum/i.test(error.errMsg || '')) {
        wx.showModal({
          title: '需要相册权限', content: '开启相册权限后，可以将图片保存到手机相册。', confirmText: '去设置',
          success: (result) => { if (result.confirm) wx.openSetting({}); },
        });
      } else if (!/cancel/i.test(error.errMsg || '')) showFailure(error, '保存失败，请重试');
    } finally { this.setData({ busy: false }); }
  },
  remove(event) {
    if (this.data.busy) return;
    const id = event.currentTarget.dataset.id;
    wx.showModal({
      title: '删除这条记录？', content: '同时清理这份本地结果，已保存到相册的图片不受影响。', confirmText: '删除', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy) return;
        this.setData({ busy: true });
        try {
          await removeHistory(id);
          await this.refresh();
          wx.showToast({ title: '已删除', icon: 'success' });
        } catch (error) { showFailure(error, '删除失败，请重试'); }
        finally { this.setData({ busy: false }); }
      },
    });
  },
  clear() {
    if (this.data.busy || !this.data.entries.length) return;
    wx.showModal({
      title: '清空所有处理记录？', content: '将清理 ' + this.data.entries.length + ' 份本地结果，已保存到相册的图片不受影响。', confirmText: '清空', confirmColor: '#c94e4e',
      success: async (result) => {
        if (!result.confirm || this.data.busy) return;
        this.setData({ busy: true });
        try {
          await clearHistory();
          await this.refresh();
          wx.showToast({ title: '已清空', icon: 'success' });
        } catch (error) { showFailure(error, '清空失败，请重试'); }
        finally { this.setData({ busy: false }); }
      },
    });
  },
  startEditing() { wx.navigateTo({ url: '/pages/editor/index?tool=compress' }); },
});
