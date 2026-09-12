const safety = require('./utils/content-safety');

App({
  onLaunch() { safety.initialize(); },
  globalData: { appName: 'LightPic Tool', version: '3.0.4' },
});
