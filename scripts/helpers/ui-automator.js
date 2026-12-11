const automator = require('miniprogram-automator');

// Simulator-only substitutions. This directory is outside the mini-program package.
async function instrument(app) {
  try {
    await app.evaluate(() => {
      if (getApp().__moderationSmoke) throw new Error('Recompile before starting another UI test');
      const safety = require('utils/content-safety.js');
      const state = getApp().__moderationSmoke = {
        safety, original: { ...safety }, cloud: {}, calls: [], approved: new Set(), mode: 'pass',
      };
      const key = (image) => JSON.stringify([image.path, image.width, image.height, image.size]);
      for (const name of ['callFunction', 'uploadFile', 'downloadFile', 'deleteFile']) {
        state.cloud[name] = wx.cloud[name];
        wx.cloud[name] = () => { throw new Error('UI tests must not contact real cloud services'); };
      }
      const moderationFailure = () => {
        const failures = {
          reject: ['REJECTED', '内容含违规信息'],
          review: ['REVIEW', '内容含违规信息'],
          unavailable: ['UNAVAILABLE', '内容检测服务暂不可用，请稍后重试'],
          timeout: ['TIMEOUT', '内容检测超时，请重新检测'],
        };
        const failure = failures[state.mode] || ['UNVERIFIED', '内容检测未完成，请稍后重试'];
        return Object.assign(new Error(failure[1]), { code: failure[0] });
      };
      safety.checkImages = async (images, options = {}) => {
        state.calls.push({ type: 'images', count: images.length, mode: state.mode });
        if (options.signal && options.signal.aborted) throw Object.assign(new Error('已取消内容检测'), { code: 'CANCELLED' });
        if (state.mode !== 'pass') throw moderationFailure();
        for (const image of images) state.approved.add(key(image));
        if (options.onProgress) options.onProgress({ completed: images.length, total: images.length, label: '检测完成' });
      };
      safety.checkText = async (text) => {
        state.calls.push({ type: 'text', mode: state.mode });
        if (state.mode !== 'pass') throw moderationFailure();
      };
      safety.assertApproved = (images) => {
        if (!images.every((image) => state.approved.has(key(image)))) {
          throw Object.assign(new Error('图片尚未完成内容检测'), { code: 'UNVERIFIED' });
        }
      };
    });
  } catch (error) { await app.disconnect(); throw error; }
  console.log('UI TEST ONLY: content moderation is simulated; no real cloud approval or delivery is being tested.');
  const disconnect = app.disconnect.bind(app);
  app.disconnect = async () => {
    try {
      await app.reLaunch('/pages/index/index');
      await app.evaluate(() => {
        const state = getApp().__moderationSmoke;
        if (!state) return;
        Object.assign(state.safety, state.original);
        Object.assign(wx.cloud, state.cloud);
        delete getApp().__moderationSmoke;
      });
    } finally { await disconnect(); }
  };
  return app;
}

module.exports = {
  ...automator,
  connect: async (options) => instrument(await automator.connect(options)),
  launch: async (options) => instrument(await automator.launch(options)),
};
