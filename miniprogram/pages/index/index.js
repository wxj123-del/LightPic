const { listHistory } = require('../../utils/history');
const { groups, searchTools, toolUrl } = require('../../utils/tool-directory');

Page({
  data: {
    groups: groups.map(({ id, name }) => ({ id, name })),
    group: groups[0].id, tools: groups[0].tools, query: '', filteredTools: [],
    recent: [], historyCount: 0, historyLoading: true, historyError: '',
  },
  onUnload() { this._gone = true; },
  onShow() { return this.refreshRecent(); },
  async refreshRecent() {
    if (this._gone) return;
    this.setData({ historyLoading: true, historyError: '' });
    try {
      const entries = await listHistory();
      if (this._gone) return;
      this.setData({ recent: entries.slice(0, 3), historyCount: entries.length });
    } catch (_) {
      if (!this._gone) this.setData({ historyError: '读取记录失败' });
    } finally {
      if (!this._gone) this.setData({ historyLoading: false });
    }
  },
  selectGroup(event) {
    const group = groups.find(item => item.id === event.currentTarget.dataset.group);
    if (group) this.setData({ group: group.id, tools: group.tools });
  },
  searchTools(event) {
    const value = String(event.detail.value || '').slice(0, 40);
    const query = value.trim() ? value : '';
    this.setData({ query, filteredTools: searchTools(query) });
  },
  clearSearch() { this.setData({ query: '', filteredTools: [] }); },
  openTool(event) {
    const url = toolUrl(event.currentTarget.dataset.tool);
    if (url) wx.navigateTo({ url });
  },
  startEditing() { wx.navigateTo({ url: '/pages/editor/index?tool=compress&pick=1' }); },
  openDemo() { wx.navigateTo({ url: '/pages/editor/index?tool=crop&demo=1' }); },
  openHistory() { wx.navigateTo({ url: '/pages/history/index' }); },
  previewRecent(event) {
    wx.previewImage({ current: event.currentTarget.dataset.path, urls: this.data.recent.map(entry => entry.path), showmenu: false });
  },
  editRecent(event) {
    const entry = this.data.recent.find(item => item.id === event.currentTarget.dataset.id);
    if (entry) wx.navigateTo({ url: toolUrl('compress', entry.path) });
  },
  onShareAppMessage() {
    return { title: 'LightPic Tool · 图片处理工具', path: '/pages/index/index', imageUrl: '/images/logo.png' };
  },
});
