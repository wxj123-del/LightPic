const engine = require('./image-engine');

const MAX_BYTES = 50 * 1024 * 1024;
const MAX_PIXELS = 64 * 1024 * 1024;
const checked = new Set();
const key = (image) => JSON.stringify([image.path, image.width, image.height, image.size]);
const failure = (code, message) => Object.assign(new Error(message), { code });

function cancelled(signal) {
  if (signal && signal.aborted) throw failure('CANCELLED', '图片检查已取消');
}

function validate(image) {
  if (!image || typeof image.path !== 'string' || !image.path
    || !Number.isSafeInteger(image.width) || !Number.isSafeInteger(image.height)
    || image.width <= 0 || image.height <= 0 || !Number.isSafeInteger(image.size) || image.size <= 0) {
    throw failure('INVALID_IMAGE', '图片文件无效，请重新选择');
  }
  if (image.size > MAX_BYTES) throw failure('TOO_LARGE', '单张图片不能超过 50 MB，请先缩小图片');
  if (image.width * image.height > MAX_PIXELS) throw failure('TOO_LARGE', '图片像素过多，请先缩小图片');
}

function assertReady(images) {
  if (!Array.isArray(images) || !images.length) throw failure('INVALID_IMAGE', '请先选择图片');
  for (const image of images) {
    validate(image);
    if (!checked.has(key(image))) throw failure('NOT_CHECKED', '图片文件已变化，请重新检查');
  }
}

// This checks local file usability only. It never classifies or approves image content.
async function checkImages(images, { signal, onProgress } = {}) {
  cancelled(signal);
  if (!Array.isArray(images) || !images.length || images.length > 54) throw failure('INVALID_IMAGE', '请选择有效的图片');
  const ready = [];
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    cancelled(signal);
    validate(image);
    checked.delete(key(image));
    if (onProgress) onProgress({ completed: index, total: images.length, label: `检查图片 ${index + 1}/${images.length}` });
    const info = await engine.getImageInfo(image.path);
    cancelled(signal);
    validate(info);
    if (info.width !== image.width || info.height !== image.height || info.size !== image.size) {
      throw failure('FILE_CHANGED', '图片文件已变化，请重新选择');
    }
    ready.push(key(image));
    if (onProgress) onProgress({ completed: index + 1, total: images.length, label: `图片检查完成 ${index + 1}/${images.length}` });
    cancelled(signal);
  }
  for (const id of ready) checked.add(id);
  while (checked.size > 180) checked.delete(checked.values().next().value);
}

async function checkText(text, { signal } = {}) {
  cancelled(signal);
  if (text === undefined || text === null || text === '') return;
  if (typeof text !== 'string' || Array.from(text).length > 100) throw failure('INVALID_TEXT', '水印文字不能超过 100 个字');
}

module.exports = { checkImages, checkText, assertReady };
