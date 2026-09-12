const fs = require('node:fs');
const vm = require('node:vm');

module.exports = (wx, safety = { assertReady() {} }) => {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../miniprogram/utils/media-access'), 'utf8'), {
    wx, module, require: () => safety,
  });
  return module.exports;
};
