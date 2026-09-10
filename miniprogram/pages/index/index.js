const { listHistory } = require('../../utils/history');

Page({
  data: {
    tools: [
      { id: 'crop', name: '自由裁剪', detail: '比例与构图', color: 'blue' },
      { id: 'resize', name: '修改尺寸', detail: '精确到像素', color: 'violet' },
      { id: 'watermark', name: '添加水印', detail: '文字与版权', color: 'amber' },
      { id: 'grid', name: '九宫格', detail: '分格更出彩', color: 'rose' },
      { id: 'collage', name: '图片拼接', detail: '多图放一起', color: 'cyan' },
      { id: 'convert', name: '格式转换', detail: 'JPG / PNG', color: 'green' },
      { id: 'pixelate', name: '像素化', detail: '细腻颗粒 / 大色块', color: 'blue' },
    ],
    recent: [], historyCount: 0,
  },
  onShow() {
    listHistory().then((entries) => {
      this.setData({ recent: entries.slice(0, 3), historyCount: entries.length });
    }).catch(() => wx.showToast({ title: '读取历史失败，请稍后重试', icon: 'none' }));
  },
  openTool(event) {
    wx.navigateTo({ url: '/pages/editor/index?tool=' + event.currentTarget.dataset.tool });
  },
  openWorkflow(event) { wx.navigateTo({ url: '/pages/workflow/index?mode=' + event.currentTarget.dataset.mode }); },
  openDemo() { wx.navigateTo({ url: '/pages/editor/index?tool=crop&demo=1' }); },
  openHistory() { wx.navigateTo({ url: '/pages/history/index' }); },
  previewRecent(event) {
    wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.recent.map((entry) => entry.path) });
  },
  onShareAppMessage() {
    return { title: 'LightPic 轻图 · 图片处理工具', path: '/pages/index/index' };
  },
});
