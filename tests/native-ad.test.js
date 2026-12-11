const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const config = require('../miniprogram/config/ads');

function component(platform = 'ios', settings = config, placement = 'toolResults') {
  let definition;
  const wx = { getDeviceInfo: () => ({ platform }), canIUse: () => true };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/components/native-ad/index.js'), 'utf8'), {
    Component: (value) => { definition = value; }, require: () => settings, wx,
  });
  const instance = {
    ...definition.methods, properties: { placement }, data: structuredClone(definition.data),
    setData(values) { Object.assign(this.data, values); },
  };
  definition.lifetimes.attached.call(instance);
  return { instance, wx, definition };
}

test('native ad failures collapse locally and a later load can recover without remounting', () => {
  const { instance, definition } = component();
  const id = instance.data.unitId;
  assert.equal(id, config.placements.toolResults);
  instance.onError();
  assert.equal(instance.data.failed, true);
  assert.equal(instance.data.unitId, id);
  instance.onLoad();
  assert.equal(instance.data.failed, false);
  assert.equal(instance.data.loaded, true);
  definition.lifetimes.detached.call(instance);
  instance.onError();
  assert.equal(instance.data.loaded, true);
});

test('simulators, unsupported clients, disabled and unknown placements never request advertisements', () => {
  assert.equal(component('devtools').instance.data.unitId, '');
  assert.equal(component('ios', { ...config, enabled: false }).instance.data.unitId, '');
  assert.equal(component('ios', config, 'missing').instance.data.unitId, '');
  assert.equal(component('ios', { enabled: true, placements: { toolResults: 'invalid' } }).instance.data.unitId, '');
  const { instance, wx } = component();
  wx.canIUse = () => false;
  instance.configure();
  assert.equal(instance.data.unitId, '');
});
