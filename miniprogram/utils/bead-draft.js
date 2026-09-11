const { validatePattern, settings } = require('./bead-pattern');
const KEY = 'lightpic.bead-draft.v1';

function readDraft() {
  const value = wx.getStorageSync(KEY);
  if (!value) return null;
  if (value.version !== 1) throw new Error('拼豆草稿版本不支持');
  validatePattern(value.pattern); settings(value.config);
  return value;
}
function saveDraft(pattern, config) {
  validatePattern(pattern);
  wx.setStorageSync(KEY, { version: 1, pattern, config: settings(config), updatedAt: Date.now() });
}
module.exports = { readDraft, saveDraft };
