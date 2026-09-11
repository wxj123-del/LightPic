const STORAGE_KEY = 'lightpic.workflow-presets.v1';
const VARIANTS_STORAGE_KEY = 'lightpic.workflow-variants.v1';
const STORAGE_VERSION = 1;
const MAX_PRESETS = 20;
const MAX_VARIANTS = 6;

const DEFAULT_CONFIG = Object.freeze({
  resizeMode: 'longEdge', edge: 1600, width: 1080, height: 1080, fit: 'cover',
  format: 'jpg', quality: 85, targetKB: 0, background: '#ffffff',
  watermarkEnabled: false, watermarkText: 'LightPic Tool', fontSize: 32,
  color: '#ffffff', opacity: 50, watermarkPosition: 'bottomRight', angle: -30,
});

function preset(id, name, overrides) {
  return Object.freeze({ id, name, builtin: true, config: Object.freeze(Object.assign({}, DEFAULT_CONFIG, overrides)) });
}

const BUILTIN_PRESETS = Object.freeze([
  preset('builtin-share', '日常分享', { edge: 1600, quality: 80, targetKB: 500 }),
  preset('builtin-product', '商品方图', { resizeMode: 'exact', width: 1080, height: 1080, fit: 'contain', quality: 90 }),
  preset('builtin-watermark', '作品水印', { edge: 2048, quality: 90, watermarkEnabled: true }),
]);

function variant(id, name, width, height, selected) {
  return Object.freeze(Object.assign({}, DEFAULT_CONFIG, { id, name, resizeMode: 'exact', width, height, selected }));
}

const DEFAULT_VARIANTS = Object.freeze([
  variant('avatar', '头像', 512, 512, true),
  variant('square', '方形配图', 1080, 1080, true),
  variant('portrait', '竖版配图', 1080, 1440, true),
  variant('landscape', '横版配图', 1200, 900, false),
]);

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberValue(value, label, min, max, integer) {
  if ((typeof value !== 'number' && typeof value !== 'string') || String(value).trim() === '') {
    throw new Error(label + '必须是数字');
  }
  const number = Number(value);
  if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
    throw new Error(label + '必须在 ' + min + ' 至 ' + max + ' 之间' + (integer ? '，且为整数' : ''));
  }
  return number;
}

function enumValue(value, label, values) {
  if (values.indexOf(value) === -1) throw new Error(label + '无效');
  return value;
}

function textValue(value, label, maxLength, allowEmpty) {
  if (typeof value !== 'string') throw new Error(label + '必须是文字');
  const text = value.trim();
  if ((!allowEmpty && !text) || Array.from(text).length > maxLength) {
    throw new Error(label + '须为 ' + (allowEmpty ? '0' : '1') + ' 至 ' + maxLength + ' 个字符');
  }
  return text;
}

function colorValue(value, label) {
  if (typeof value !== 'string' || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error(label + '须为六位十六进制颜色');
  return value.toLowerCase();
}

function validateConfig(input = {}) {
  if (!isObject(input)) throw new Error('处理配置无效');
  const value = {};
  Object.keys(DEFAULT_CONFIG).forEach((key) => {
    value[key] = Object.prototype.hasOwnProperty.call(input, key) ? input[key] : DEFAULT_CONFIG[key];
  });
  value.resizeMode = enumValue(value.resizeMode, '尺寸模式', ['original', 'longEdge', 'exact']);
  value.fit = enumValue(value.fit, '适配方式', ['cover', 'contain']);
  value.format = enumValue(value.format, '图片格式', ['jpg', 'png']);
  value.edge = numberValue(value.edge, '最长边', 1, 4096, true);
  value.width = numberValue(value.width, '宽度', 1, 4096, true);
  value.height = numberValue(value.height, '高度', 1, 4096, true);
  if (value.resizeMode === 'exact' && value.width * value.height > 12000000) throw new Error('输出尺寸不能超过 1200 万像素');
  value.quality = numberValue(value.quality, '图片质量', 1, 100);
  value.targetKB = numberValue(value.targetKB, '目标体积', 0, 61440);
  if (value.format === 'png' && value.targetKB > 0) throw new Error('PNG 不支持目标体积，请改为 JPG 或取消体积限制');
  value.background = colorValue(value.background, '背景颜色');
  if (typeof value.watermarkEnabled !== 'boolean') throw new Error('水印开关无效');
  value.watermarkText = textValue(value.watermarkText, '水印文字', 60, !value.watermarkEnabled);
  value.fontSize = numberValue(value.fontSize, '水印字号', 1, 400);
  value.color = colorValue(value.color, '水印颜色');
  value.opacity = numberValue(value.opacity, '水印不透明度', 0, 100);
  value.watermarkPosition = enumValue(value.watermarkPosition, '水印位置', ['bottomRight', 'center', 'tile']);
  value.angle = numberValue(value.angle, '水印角度', -180, 180);
  return value;
}

function validateId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error('配置标识无效');
  return id;
}

function normalizePreset(entry) {
  if (!isObject(entry)) throw new Error('预设无效');
  if (!isObject(entry.config)) throw new Error('处理配置无效');
  const id = validateId(entry.id);
  if (id.indexOf('builtin-') === 0) throw new Error('内置预设不能覆盖');
  return { id, name: textValue(entry.name, '预设名称', 24, false), config: validateConfig(entry.config), builtin: false };
}

function normalizeVariants(variants) {
  if (!Array.isArray(variants) || !variants.length || variants.length > MAX_VARIANTS) throw new Error('请保留 1 至 6 个输出规格');
  const ids = new Set();
  const names = new Set();
  return variants.map((entry) => {
    if (!isObject(entry)) throw new Error('输出规格无效');
    const id = validateId(entry.id);
    const name = textValue(entry.name, '规格名称', 24, false);
    if (ids.has(id) || names.has(name)) throw new Error('规格标识与名称不能重复');
    if (typeof entry.selected !== 'boolean') throw new Error('规格选中状态无效');
    ids.add(id);
    names.add(name);
    return Object.assign(validateConfig(entry), { id, name, selected: entry.selected });
  });
}

function readEnvelope(key, field) {
  const stored = wx.getStorageSync(key);
  if (stored === '' || stored === undefined) return { entries: null, damaged: false };
  if (!isObject(stored) || stored.version !== STORAGE_VERSION || !Array.isArray(stored[field])) {
    return { entries: null, damaged: true };
  }
  return { entries: stored[field], damaged: false };
}

function readPresets() {
  const envelope = readEnvelope(STORAGE_KEY, 'presets');
  const entries = [];
  const ids = new Set();
  let damaged = envelope.damaged;
  if (envelope.entries) {
    if (envelope.entries.length > MAX_PRESETS) damaged = true;
    envelope.entries.forEach((entry) => {
      try {
        const normalized = normalizePreset(entry);
        if (ids.has(normalized.id) || entries.length >= MAX_PRESETS) throw new Error('重复或过多的预设');
        ids.add(normalized.id);
        entries.push(normalized);
      } catch (_) {
        damaged = true;
      }
    });
  }
  return { entries, damaged };
}

function writablePresets() {
  const stored = readPresets();
  if (stored.damaged) throw new Error('本地预设数据异常，已保留原数据，暂时无法修改');
  return stored.entries;
}

function listPresets() {
  let custom = [];
  try { custom = readPresets().entries; } catch (_) { /* Storage can be unavailable before WeChat finishes initialization. */ }
  return BUILTIN_PRESETS.map((entry) => ({
    id: entry.id, name: entry.name, builtin: true, config: Object.assign({}, entry.config),
  })).concat(custom);
}

function savePreset(input) {
  if (!isObject(input)) throw new Error('预设无效');
  const entries = writablePresets();
  const updating = input.id !== undefined;
  if (updating && BUILTIN_PRESETS.some((entry) => entry.id === input.id)) throw new Error('内置预设不能覆盖，请另存为自定义预设');
  const id = updating ? input.id : 'custom-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const entry = normalizePreset({ id, name: input.name, config: input.config });
  const index = entries.findIndex((item) => item.id === entry.id);
  if (updating && index === -1) throw new Error('该预设不存在，请另存为新预设');
  if (!updating && index !== -1) throw new Error('预设标识冲突，请重试');
  if (!updating && entries.length >= MAX_PRESETS) throw new Error('最多保存 20 个自定义预设，请先删除不需要的预设');
  if (updating) entries[index] = entry;
  else entries.push(entry);
  wx.setStorageSync(STORAGE_KEY, { version: STORAGE_VERSION, presets: entries });
  return Object.assign({}, entry, { config: Object.assign({}, entry.config) });
}

function deletePreset(id) {
  validateId(id);
  if (id.indexOf('builtin-') === 0) throw new Error('内置预设不能删除');
  const entries = writablePresets();
  const retained = entries.filter((entry) => entry.id !== id);
  if (retained.length === entries.length) return false;
  wx.setStorageSync(STORAGE_KEY, { version: STORAGE_VERSION, presets: retained });
  return true;
}

function listVariants() {
  try {
    const stored = readEnvelope(VARIANTS_STORAGE_KEY, 'variants');
    if (!stored.damaged && stored.entries) return normalizeVariants(stored.entries);
  } catch (_) { /* Keep the persisted value intact when it cannot be read or validated. */ }
  return DEFAULT_VARIANTS.map((entry) => Object.assign({}, entry));
}

function saveVariants(variants) {
  const normalized = normalizeVariants(variants);
  const stored = readEnvelope(VARIANTS_STORAGE_KEY, 'variants');
  if (stored.damaged) throw new Error('本地规格数据异常，已保留原数据，暂时无法修改');
  if (stored.entries) {
    try { normalizeVariants(stored.entries); }
    catch (_) { throw new Error('本地规格数据异常，已保留原数据，暂时无法修改'); }
  }
  wx.setStorageSync(VARIANTS_STORAGE_KEY, { version: STORAGE_VERSION, variants: normalized });
  return normalized.map((entry) => Object.assign({}, entry));
}

module.exports = {
  DEFAULT_CONFIG, BUILTIN_PRESETS, DEFAULT_VARIANTS, MAX_PRESETS, MAX_VARIANTS,
  validateConfig, listPresets, savePreset, deletePreset, listVariants, saveVariants,
};
