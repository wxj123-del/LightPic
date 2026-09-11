const fs = require('node:fs');
const vm = require('node:vm');

module.exports = (wx) => {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../../miniprogram/utils/media-access'), 'utf8'), { wx, module });
  return module.exports;
};
