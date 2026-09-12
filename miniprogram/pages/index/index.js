const { listHistory } = require('../../utils/history');

Page({
  data: {
    tools: [
      { id: 'compress', name: '图片压缩', color: 'green' },
      { id: 'crop', name: '裁剪', color: 'blue' },
      { id: 'resize', name: '修改尺寸', color: 'blue' },
      { id: 'convert', name: '格式转换', color: 'green' },
      { id: 'watermark', name: '加水印', color: 'amber' },
      { id: 'collage', name: '拼图', color: 'rose' },
      { id: 'grid', name: '九宫格', color: 'rose' },
      { id: 'pixelate', name: '像素化', color: 'amber' },
    ],
    recent: [], historyCount: 0,
  },
  onUnload() { this._gone = true; },
  onShow() {
    listHistory().then((entries) => {
      if (this._gone) return;
      this.setData({ recent: entries.slice(0, 3), historyCount: entries.length });
    }).catch(() => { if (!this._gone) wx.showToast({ title: '读取历史失败，请稍后重试', icon: 'none' }); });
  },
  openTool(event) {
    wx.navigateTo({ url: '/pages/editor/index?tool=' + event.currentTarget.dataset.tool });
  },
  openWorkflow(event) { wx.navigateTo({ url: '/pages/workflow/index?mode=' + event.currentTarget.dataset.mode }); },
  openBeads() { wx.navigateTo({ url: '/pages/beads/index' }); },
  openPortrait() { wx.navigateTo({ url: '/pages/portrait/index' }); },
  openDemo() { wx.navigateTo({ url: '/pages/editor/index?tool=crop&demo=1' }); },
  openHistory() { wx.navigateTo({ url: '/pages/history/index' }); },
  previewRecent(event) {
    wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.recent.map((entry) => entry.path), showmenu: false });
  },
  onShareAppMessage() {
    return { title: 'LightPic Tool · 图片处理工具', path: '/pages/index/index', imageUrl: '/images/logo.png' };
  },
});
