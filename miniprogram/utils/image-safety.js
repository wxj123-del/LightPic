const files = require('./local-image-check');
const safety = require('./content-safety');

const blocked = new Map();
const key = (image) => JSON.stringify([image.path, image.width, image.height, image.size]);
const failure = (code, message) => Object.assign(new Error(message), { code });

function cancelled(options) {
  if (options.signal && options.signal.aborted) throw failure('CANCELLED', '图片检查已取消');
}

function rememberBlocked(images, error) {
  if (!['REJECTED', 'REVIEW'].includes(error.code)) return;
  for (const image of images) blocked.set(key(image), error);
  while (blocked.size > 180) blocked.delete(blocked.keys().next().value);
}

async function checkImages(images, options = {}) {
  await files.checkImages(images, { signal: options.signal });
  cancelled(options);

  // A derived output is only eligible after its source has an active cloud verdict.
  // Local file validation never substitutes for content moderation.
  if (options.sources) assertReady(options.sources);
  cancelled(options);

  const previouslyRejected = images.find((image) => blocked.has(key(image)));
  if (previouslyRejected) {
    // Do not turn a known rejection into an unreviewed deliverable during an outage.
    // A later successful cloud check below can clear this memory and re-evaluate it.
    try {
      await safety.checkImages(images, options);
    } catch (error) {
      if (['CLOUD_EXPIRED', 'UNAVAILABLE', 'TIMEOUT'].includes(error.code)) throw blocked.get(key(previouslyRejected));
      rememberBlocked(images, error);
      throw error;
    }
    for (const image of images) blocked.delete(key(image));
    return 'cloud';
  }

  try {
    await safety.checkImages(images, options);
  } catch (error) {
    rememberBlocked(images, error);
    throw error;
  }
  cancelled(options);
  for (const image of images) blocked.delete(key(image));
  return 'cloud';
}

async function checkText(text, options = {}) {
  await files.checkText(text, options);
  cancelled(options);
  await safety.checkText(text, options);
  cancelled(options);
  return 'cloud';
}

function assertReady(images) {
  files.assertReady(images);
  const rejected = images.find((image) => blocked.has(key(image)));
  if (rejected) throw blocked.get(key(rejected));
  safety.assertApproved(images);
  return 'cloud';
}

module.exports = { checkImages, checkText, assertReady };
