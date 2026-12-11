const safety = require('../../utils/image-safety');
const media = require('../../utils/media-access');
const session = require('../../utils/tool-session');
const history = require('../../utils/history');
const { readToolPath } = require('../../utils/tool-directory');

function makePage(tool, title, editor) {
  return {
    ...editor,
    data: { ready: false, busy: false, status: '', error: '', images: [], result: null, ...editor.data },
    onLoad(query) { this._incomingImage = readToolPath(query); },
    onReady() {
      this.createSelectorQuery().select('#work').fields({ node: true }).exec(nodes => {
        if (this._gone) return;
        this._work = nodes[0] && nodes[0].node;
        this.setData({ ready: !!this._work, error: this._work ? '' : '画布加载失败，请重新打开工具' });
        if (this._work && this._incomingImage) {
          const path = this._incomingImage;
          this._incomingImage = '';
          this.run('正在读取图片', async signal => this.install(await session.readImages([path], { signal }), signal));
        }
      });
    },
    onUnload() {
      this._gone = true;
      if (this._signal) this._signal.aborted = true;
      if (!this.data.busy) this.clearResult();
    },
    locked() { return this._gone || this.data.busy || !this.data.ready; },
    async run(status, action) {
      if (this.locked()) return;
      const signal = this._signal = { aborted: false };
      this.setData({ busy: true, status, error: '' });
      try { await action(signal); }
      catch (error) { if (!this._gone && error.code !== 'CANCELLED') this.setData({ error: error.message || '操作失败，请重试' }); }
      finally {
        if (this._gone) this.clearResult();
        else this.setData({ busy: false, status: '' });
      }
    },
    clearResult() {
      if (this.data.result) session.cleanup([this.data.result.path]);
      if (!this._gone) this.setData({ result: null });
    },
    choose() {
      const many = tool === 'stitch';
      if (many && this.data.images.length >= 9) return;
      return this.run('正在读取截图', async signal => {
        const paths = await media.chooseImages(many ? 9 - this.data.images.length : 1, { isActive: () => !this._gone });
        session.active(signal);
        const added = await session.readImages(paths, { signal });
        await this.install(many ? this.data.images.concat(added) : added, signal);
      });
    },
    generate() {
      if (!this.canGenerate()) return;
      return this.run('正在生成并检查成品', async signal => {
        const sources = this.data.images;
        await safety.checkImages(sources, { signal });
        session.active(signal);
        const output = await this.renderOutput(signal);
        try {
          session.active(signal);
          output.label = title;
          await safety.checkImages([output], { sources, signal });
          session.active(signal); safety.assertReady([output]);
        } catch (e) { session.cleanup([output.path]); throw e; }
        this.clearResult();
        this.setData({ result: output });
        try { await history.addHistory([output], tool); }
        catch (_) { if (!this._gone) this.setData({ error: '历史保存失败，当前成品仍可保存或分享' }); }
        if (!this._gone) wx.pageScrollTo({ selector: '#output', duration: 120 });
      });
    },
    deliver(event) {
      const output = this.data.result;
      if (!output) return;
      return this.run('正在导出', async () => {
        const options = { isActive: () => !this._gone, assertReady: safety.assertReady };
        if (event.currentTarget.dataset.action === 'share') await media.shareImage(output, options);
        else {
          await media.saveImages([output], options);
          if (!this._gone) wx.showToast({ title: '已保存到相册', icon: 'success' });
        }
      });
    },
    preview() {
      if (!this.locked() && this.data.result) wx.previewImage({ urls: [this.data.result.path], showmenu: false });
    },
    onShareAppMessage() {
      return { title: 'LightPic Tool · ' + title, path: '/packages/screenshots/pages/' + tool + '/index', imageUrl: '/images/logo.png' };
    },
  };
}

module.exports = { makePage };
