const config = require('../../config/ads');

Component({
  properties: { placement: { type: String, value: 'toolResults' } },
  data: { unitId: '', loaded: false, failed: false },
  observers: { placement() { if (this._attached) this.configure(); } },
  lifetimes: {
    attached() { this._attached = true; this.configure(); },
    detached() { this._attached = false; },
  },
  methods: {
    configure() {
      let supported = false;
      try {
        const device = typeof wx.getDeviceInfo === 'function' ? wx.getDeviceInfo() : wx.getSystemInfoSync();
        supported = device.platform !== 'devtools' && wx.canIUse('ad-custom');
      } catch (_) { /* Unsupported clients keep the tool fully usable. */ }
      const id = config.enabled && supported && config.placements[this.properties.placement];
      this.setData({ unitId: /^adunit-[a-f0-9]{16}$/.test(id || '') ? id : '', loaded: false, failed: false });
    },
    onLoad() { if (this._attached) this.setData({ loaded: true, failed: false }); },
    onError() { if (this._attached) this.setData({ loaded: false, failed: true }); },
  },
});
