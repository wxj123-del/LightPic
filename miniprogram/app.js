const contentSafety = require('./utils/content-safety');

App({
  onLaunch() { contentSafety.initialize(); },
  globalData: { appName: 'LightPic Tool', version: '3.0.0' },
});
