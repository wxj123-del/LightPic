const { chooseNextTool } = require('../../utils/tool-directory');

Component({
  properties: { path: String, disabled: Boolean },
  lifetimes: {
    detached() { this._gone = true; },
  },
  methods: {
    async open() {
      if (this._opening || this.data.disabled || !this.data.path) return;
      const path = this.data.path;
      this._opening = true;
      try {
        await chooseNextTool(path, () => !this._gone && !this.data.disabled && this.data.path === path);
      } finally {
        this._opening = false;
      }
    },
  },
});
