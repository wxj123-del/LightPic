const contentSafety = require('./utils/content-safety');

App({
  onLaunch() { contentSafety.initialize(); },
  globalData: { appName: 'LightPic', version: '3.0.0' },
});
