const STORAGE_KEY = 'lightpic.history.v1';
const MAX_ENTRIES = 20;
const MAX_BYTES = 60 * 1024 * 1024;
const TOOL_NAMES = {
  compress: '图片压缩', crop: '自由裁剪', resize: '修改尺寸',
  watermark: '添加水印', grid: '九宫格', collage: '图片拼接', convert: '格式转换',
  pixelate: '像素化', beads: '拼豆图纸', portrait: '人像抠图',
  batch: '批量处理', variants: '多规格输出',
  annotate: '截图标注', stitch: '聊天长截图', idprint: '证件照排版',
  repair: '去水印',
};

let pending = Promise.resolve();
const backups = new Map();
const resultKey = (image) => JSON.stringify([image.path, image.width, image.height, image.size]);

function pruneBackups(entries) {
  const paths = new Set(entries.map((entry) => entry.path));
  for (const [key, entry] of backups) if (!paths.has(entry.path)) backups.delete(key);
}

function serialize(action) {
  const next = pending.then(action, action);
  pending = next.catch(() => {});
  return next;
}

function directory() { return wx.env.USER_DATA_PATH + '/lightpic-history'; }

function isOwnedPath(path) {
  return typeof path === 'string' && path.indexOf(directory() + '/') === 0 &&
    /^[a-z0-9-]+\.(?:jpg|png)$/.test(path.slice(directory().length + 1));
}

function callFile(method, options) {
  return new Promise((resolve, reject) => {
    wx.getFileSystemManager()[method](Object.assign({}, options, { success: resolve, fail: reject }));
  });
}

function fileSize(path) { return callFile('getFileInfo', { filePath: path }).then((info) => info.size); }

function unlinkOwned(path) {
  if (!isOwnedPath(path)) return Promise.resolve();
  return callFile('unlink', { filePath: path }).catch(() => {});
}

function sizeText(bytes) {
  if (bytes >= 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  return Math.max(1, Math.round(bytes / 1024)) + ' KB';
}

function dateText(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  const time = String(date.getHours()).padStart(2, '0') + ':' + String(date.getMinutes()).padStart(2, '0');
  if (date.toDateString() === today.toDateString()) return '今天 ' + time;
  return (date.getMonth() + 1) + '月' + date.getDate() + '日 ' + time;
}

function decorate(entry) {
  return Object.assign({}, entry, { sizeText: sizeText(entry.size), dateText: dateText(entry.createdAt) });
}

function readStored() {
  const stored = wx.getStorageSync(STORAGE_KEY);
  return Array.isArray(stored) ? stored.filter((entry) => entry && entry.id && isOwnedPath(entry.path)) : [];
}

async function validEntries() {
  const stored = readStored();
  const valid = [];
  for (const entry of stored) {
    try {
      const size = await fileSize(entry.path);
      if (Number.isFinite(size) && size > 0) valid.push(Object.assign({}, entry, { size }));
    } catch (_) {
      // WeChat can clear local files while leaving a stale history entry.
    }
  }
  if (valid.length !== stored.length) wx.setStorageSync(STORAGE_KEY, valid);
  pruneBackups(valid);
  return valid;
}

function listHistory() {
  return serialize(async () => (await validEntries()).map(decorate));
}

function addHistory(results, tool) {
  return serialize(async () => {
    const inputs = Array.isArray(results) ? results : [results];
    if (!inputs.length) return [];
    const oldEntries = await validEntries();
    try {
      await callFile('access', { path: directory() });
    } catch (_) {
      await callFile('mkdir', { dirPath: directory(), recursive: true });
    }
    const added = [];
    const copiedPaths = [];
    const copiedSources = [];
    let addedBytes = 0;
    try {
      for (let index = 0; index < inputs.length; index += 1) {
        const result = inputs[index] || {};
        const source = result.path || result.tempFilePath || result.filePath;
        if (typeof source !== 'string' || !source) throw new Error('图片文件不存在');
        const size = await fileSize(source);
        if (!Number.isFinite(size) || size <= 0) throw new Error('图片文件为空');
        if (size > MAX_BYTES) throw new Error('单张图片超过历史记录的 60 MB 限制');
        if (added.length >= MAX_ENTRIES || addedBytes + size > MAX_BYTES) continue;
        const suppliedFormat = String(result.format || '').toLowerCase();
        const extension = suppliedFormat ? (suppliedFormat === 'png' ? 'png' : 'jpg') : (/\.png(?:$|\?)/i.test(source) ? 'png' : 'jpg');
        const createdAt = Date.now();
        const id = createdAt.toString(36) + '-' + Math.random().toString(36).slice(2, 9) + '-' + index;
        const path = directory() + '/' + id + '.' + extension;
        await callFile('copyFile', { srcPath: source, destPath: path });
        copiedPaths.push(path);
        copiedSources.push(resultKey(result));
        addedBytes += size;
        added.push({
          id, path, width: Number(result.width) || 0, height: Number(result.height) || 0,
          size, format: extension.toUpperCase(), tool: tool || result.tool || 'compress', createdAt,
          label: String(result.label || TOOL_NAMES[tool || result.tool] || '处理结果').slice(0, 70),
        });
      }
      const candidates = added.concat(oldEntries);
      const keep = [];
      const removed = [];
      let bytes = 0;
      for (const entry of candidates) {
        if (keep.length < MAX_ENTRIES && bytes + entry.size <= MAX_BYTES) {
          keep.push(entry);
          bytes += entry.size;
        } else removed.push(entry);
      }
      wx.setStorageSync(STORAGE_KEY, keep);
      pruneBackups(keep);
      added.forEach((entry, index) => {
        if (keep.some((saved) => saved.id === entry.id)) backups.set(copiedSources[index], entry);
      });
      for (const entry of removed) await unlinkOwned(entry.path);
      return added.filter((entry) => keep.some((saved) => saved.id === entry.id)).map(decorate);
    } catch (error) {
      for (const path of copiedPaths) await unlinkOwned(path);
      throw error;
    }
  });
}

function removeHistory(id) {
  return serialize(async () => {
    const entries = await validEntries();
    const removed = entries.filter((entry) => entry.id === id);
    wx.setStorageSync(STORAGE_KEY, entries.filter((entry) => entry.id !== id));
    pruneBackups(entries.filter((entry) => entry.id !== id));
    for (const entry of removed) await unlinkOwned(entry.path);
  });
}

function clearHistory() {
  return serialize(async () => {
    const entries = readStored();
    wx.setStorageSync(STORAGE_KEY, []);
    backups.clear();
    for (const entry of entries) await unlinkOwned(entry.path);
  });
}

function findBackup(image) {
  return serialize(async () => {
    await validEntries();
    const entry = backups.get(resultKey(image));
    return entry ? Object.assign({}, entry) : null;
  });
}

module.exports = { listHistory, addHistory, removeHistory, clearHistory, findBackup };
