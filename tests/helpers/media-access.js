const fs = require('node:fs');
const vm = require('node:vm');

module.exports = (wx, safety = { assertReady() {} }, history = { async findBackup() { return null; } }) => {
  const manager = wx.getFileSystemManager ? wx.getFileSystemManager() : {};
  if (!manager.access) manager.access = (args) => args.success({});
  const getManager = wx.getFileSystemManager;
  wx.getFileSystemManager = getManager ? () => Object.assign({ access: manager.access }, getManager()) : () => manager;
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../miniprogram/utils/media-access'), 'utf8'), {
    wx, module, require: (name) => name === './history' ? history : safety,
  });
  return module.exports;
};
