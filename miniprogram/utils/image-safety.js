const files = require('./local-image-check');
const safety = require('./content-safety');
const config = require('../config/content-safety');

const LOCAL_MODE = 'local-mode';
const local = new Set();
const blocked = new Map();
let retryAt = 0;
const key = (image) => JSON.stringify([image.path, image.width, image.height, image.size]);
const failure = (code, message) => Object.assign(new Error(message), { code });
const localAllowed = (options) => options.allowLocalProcessing !== false && config.localProcessingOnUnavailable === true;
function cancelled(options) {
  if (options.signal && options.signal.aborted) throw failure('CANCELLED', '图片检查已取消');
}
function markLocal(images) {
  for (const image of images) local.add(key(image));
  while (local.size > 180) local.delete(local.values().next().value);
}
async function moderate(run, options) {
  cancelled(options);
  if (localAllowed(options) && retryAt > Date.now()) return LOCAL_MODE;
  try { await run(); retryAt = 0; }
  catch (error) {
    cancelled(options);
    if (!localAllowed(options) || !['CLOUD_EXPIRED', 'UNAVAILABLE', 'TIMEOUT'].includes(error.code)) throw error;
    // Local file validation never creates a content moderation approval.
    retryAt = Date.now() + 60000;
    return LOCAL_MODE;
  }
  cancelled(options);
}

async function checkImages(images, options = {}) {
  await files.checkImages(images, { signal: options.signal });
  const sourceIsLocal = options.sources && options.sources.some((image) => local.has(key(image)));
  if (options.sources) assertReady(options.sources, { allowLocalProcessing: options.allowLocalProcessing });
  for (const image of images) local.delete(key(image));
  cancelled(options);
  let mode;
  if (localAllowed(options) && (sourceIsLocal || options.localText === true)) mode = LOCAL_MODE;
  else {
    try { mode = await moderate(() => safety.checkImages(images, options), options); }
    catch (error) {
      if (['REJECTED', 'REVIEW'].includes(error.code)) {
        for (const image of images) blocked.set(key(image), error);
        while (blocked.size > 180) blocked.delete(blocked.keys().next().value);
      }
      throw error;
    }
  }
  cancelled(options);
  if (mode === LOCAL_MODE) {
    const rejected = images.find((image) => blocked.has(key(image)));
    if (rejected) throw blocked.get(key(rejected));
    markLocal(images);
    if (options.onProgress) options.onProgress({ completed: images.length, total: images.length, label: '本地文件检查完成，未完成内容合规检测' });
  } else for (const image of images) blocked.delete(key(image));
  return mode;
}

async function checkText(text, options = {}) {
  await files.checkText(text, options);
  return moderate(() => safety.checkText(text, options), options);
}

function assertReady(images, options = {}) {
  files.assertReady(images);
  const rejected = images.find((image) => blocked.has(key(image)));
  if (rejected) throw blocked.get(key(rejected));
  const localImages = images.filter((image) => local.has(key(image)));
  if (localImages.length && !localAllowed(options)) {
    throw failure('UNVERIFIED', '当前要求云端内容审核，请重新检测');
  }
  const cloudImages = images.filter((image) => !local.has(key(image)));
  if (cloudImages.length) safety.assertApproved(cloudImages);
  return localImages.length ? LOCAL_MODE : 'cloud';
}

module.exports = { checkImages, checkText, assertReady };
