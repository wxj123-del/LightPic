const safety = require('./image-safety');
const history = require('./history');

function failure(code, message) { return Object.assign(new Error(message), { code, mediaAccess: true }); }
function active(options) {
  if (options.isActive && !options.isActive()) throw failure('CANCELLED', '操作已取消');
}
function normalize(error, fallback) {
  const message = error && (error.errMsg || error.message) || '';
  if (/privacy.*(banned|not declared)|appid privacy api banned/i.test(message)) {
    return failure('PRIVACY_CONFIG', '暂时无法访问相册，请联系开发者完善隐私保护指引');
  }
  if (Number(error && (error.errno || error.errCode)) === 104 || /privacy|隐私/i.test(message)) {
    return failure('PRIVACY_DENIED', '尚未同意隐私保护指引，请稍后重试');
  }
  if (/cancel/i.test(message)) return failure('CANCELLED', '操作已取消');
  if (/system.*(denied|deny|permission)|system permission/i.test(message)) {
    return failure('SYSTEM_PERMISSION', '微信的相册权限未开启，请在手机系统设置中开启后重试');
  }
  if (Number(error && (error.errno || error.errCode)) === 103 || /auth deny|auth denied|authorize|permission|scope\.writePhotosAlbum/i.test(message)) {
    return failure('ALBUM_PERMISSION', '相册权限未开启，图片已保留，可重新保存');
  }
  return failure('MEDIA_FAILED', fallback);
}
function call(method, args = {}) {
  return new Promise((resolve, reject) => {
    try { wx[method](Object.assign({}, args, { success: resolve, fail: reject })); }
    catch (error) { reject(error); }
  });
}
function systemDenied() {
  try { return typeof wx.getAppAuthorizeSetting === 'function' && wx.getAppAuthorizeSetting().albumAuthorized === 'denied'; }
  catch (_) { return false; }
}
async function albumSetting(options) {
  active(options);
  try { return (await call('getSetting')).authSetting || {}; }
  catch (error) { throw normalize(error, '无法读取相册权限，请重试'); }
}

function openPermissionSettings(system, options) {
  active(options);
  const method = system ? 'openAppAuthorizeSetting' : 'openSetting';
  const denied = () => failure(system ? 'SYSTEM_PERMISSION' : 'ALBUM_PERMISSION', system
    ? '微信的相册权限未开启，请在手机系统设置中开启后重试'
    : '相册权限未开启，图片已保留，可重新保存');
  if (typeof wx[method] !== 'function') return Promise.reject(denied());
  return new Promise((resolve, reject) => {
    try {
      wx.showModal({
        title: system ? '需要开启微信相册权限' : '需要相册权限',
        content: system ? '手机系统未允许微信访问相册。开启后可保存图片。' : '允许保存到相册后，可继续保存这次生成的图片。',
        confirmText: '去设置', cancelText: '暂不',
        success(answer) {
          try {
            active(options);
            if (!answer.confirm) { reject(denied()); return; }
            // Both settings APIs require a user gesture; invoke inside the modal click callback.
            wx[method]({ success: resolve, fail: () => reject(denied()) });
          } catch (error) { reject(error); }
        },
        fail: () => reject(denied()),
      });
    } catch (error) { reject(normalize(error, '无法打开相册设置，请稍后重试')); }
  });
}

async function recoverPermission(system, options) {
  const setting = await openPermissionSettings(system, options);
  active(options);
  if (system) {
    if (systemDenied()) throw failure('SYSTEM_PERMISSION', '微信的相册权限未开启，返回后请再次保存');
  } else if (!setting.authSetting || setting.authSetting['scope.writePhotosAlbum'] !== true) {
    throw failure('ALBUM_PERMISSION', '相册权限未开启，图片已保留，可重新保存');
  }
}

function verifyForExport(images, options) {
  const finish = () => {
    active(options);
    safety.assertReady(images);
    if (options.assertReady) options.assertReady(images);
  };
  try { finish(); }
  catch (error) {
    if (!['UNVERIFIED', 'NOT_CHECKED'].includes(error.code)) throw error;
    const signal = { get aborted() { return !!options.isActive && !options.isActive(); } };
    return (async () => {
      try {
        if (wx.showLoading) wx.showLoading({ title: '正在重新检测', mask: true });
        await safety.checkImages(images, { signal, onProgress: ({ label }) => {
          if (!signal.aborted && wx.showLoading) wx.showLoading({ title: label, mask: true });
        } });
      } finally { if (wx.hideLoading) wx.hideLoading(); }
      finish();
    })();
  }
}

async function localImages(images, options) {
  active(options);
  if (!Array.isArray(images) || !images.length || images.some((image) => !image || typeof image.path !== 'string' || !image.path)) {
    throw failure('FILE_MISSING', '图片文件不存在，请重新生成');
  }
  const available = [];
  const exists = (path) => new Promise((resolve) => {
    try { wx.getFileSystemManager().access({ path, success: () => resolve(true), fail: () => resolve(false) }); }
    catch (_) { resolve(false); }
  });
  for (const image of images) {
    active(options);
    if (await exists(image.path)) available.push(image);
    else {
      let backup;
      try { backup = await history.findBackup(image); } catch (_) { /* History is optional; never skip export validation. */ }
      active(options);
      if (!backup || !await exists(backup.path)) throw failure('FILE_MISSING', '图片临时文件已失效，请从处理历史选择图片或重新生成');
      available.push(backup);
    }
  }
  active(options);
  return available;
}

async function saveImages(images, options = {}) {
  images = await localImages(images, options);
  await verifyForExport(images, options);
  const settings = await albumSetting(options);
  active(options);
  const recovered = new Set();
  if (settings['scope.writePhotosAlbum'] === false) {
    await recoverPermission(false, options);
    recovered.add(false);
  }
  if (systemDenied()) {
    await recoverPermission(true, options);
    recovered.add(true);
  }
  let saved = 0;
  for (const image of images) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      active(options);
      // A permission dialog can outlive the selected result, so recheck before each write.
      const [current] = await localImages([image], options);
      await verifyForExport([current], options);
      try {
        await call('saveImageToPhotosAlbum', { filePath: current.path });
        saved += 1;
        // View updates must never change the outcome of a completed native write.
        try { if (options.onSaved) options.onSaved(saved); } catch (_) { /* The returned count remains authoritative. */ }
        break;
      } catch (error) {
        active(options);
        const problem = normalize(error, '保存失败，请检查相册空间后重试');
        if (!['ALBUM_PERMISSION', 'SYSTEM_PERMISSION'].includes(problem.code)) throw problem;
        if (typeof wx.getPrivacySetting === 'function') {
          let privacy;
          try { privacy = await call('getPrivacySetting'); } catch (_) { /* Native save failed; permission recovery remains bounded. */ }
          active(options);
          if (privacy && privacy.needAuthorization) throw failure('PRIVACY_DENIED', '尚未同意隐私保护指引，请稍后重试');
        }
        const current = await albumSetting(options);
        const system = systemDenied() || problem.code === 'SYSTEM_PERMISSION' || current['scope.writePhotosAlbum'] === true;
        if (recovered.has(system)) throw problem;
        await recoverPermission(system, options);
        recovered.add(system);
      }
    }
  }
  return saved;
}

async function chooseImages(count, options = {}) {
  active(options);
  try {
    const result = await call('chooseMedia', { count, mediaType: ['image'], sizeType: ['original'], sourceType: ['album', 'camera'] });
    active(options);
    return result.tempFiles.map((file) => file.tempFilePath);
  } catch (error) {
    if (error.mediaAccess) throw error;
    const problem = normalize(error, '无法选择图片，请检查微信的照片或相机权限后重试');
    if (['ALBUM_PERMISSION', 'SYSTEM_PERMISSION'].includes(problem.code)) {
      throw failure('MEDIA_PERMISSION', '无法选择图片，请在微信或手机系统设置中检查照片和相机权限');
    }
    throw problem;
  }
}

async function shareImage(image, options = {}) {
  [image] = await localImages([image], options);
  const verification = verifyForExport([image], options);
  if (verification) await verification;
  if (typeof wx.showShareImageMenu !== 'function'
    || (typeof wx.canIUse === 'function' && !wx.canIUse('showShareImageMenu'))) {
    throw failure('SHARE_UNSUPPORTED', '当前微信不支持图片分享，请升级微信，或保存到相册后在聊天中发送');
  }
  try {
    await call('showShareImageMenu', { path: image.path, needShowEntrance: true, entrancePath: 'pages/index/index' });
    // A successful callback only confirms the menu opened, not that a friend received the image.
  } catch (error) {
    if (/cancel/i.test(error && (error.errMsg || error.message) || '')) throw failure('CANCELLED', '已取消分享');
    throw failure('SHARE_FAILED', '无法打开图片分享，请重试或保存到相册后发送');
  }
}

async function verifyMedia(file, options) {
  active(options);
  if (typeof options.assertReady !== 'function') throw failure('UNVERIFIED', '文件尚未完成检测');
  await options.assertReady(file);
  active(options);
}

async function saveVideo(file, options = {}) {
  await verifyMedia(file, options);
  const settings = await albumSetting(options);
  const recovered = new Set();
  if (settings['scope.writePhotosAlbum'] === false) { await recoverPermission(false, options); recovered.add(false); }
  if (systemDenied()) { await recoverPermission(true, options); recovered.add(true); }
  for (let attempt = 0; attempt < 3; attempt++) {
    await verifyMedia(file, options);
    try { await call('saveVideoToPhotosAlbum', { filePath: file.path }); return; }
    catch (problem) {
      active(options);
      const reason = normalize(problem, '视频保存失败，请检查相册空间后重试');
      if (!['ALBUM_PERMISSION', 'SYSTEM_PERMISSION'].includes(reason.code)) throw reason;
      if (typeof wx.getPrivacySetting === 'function') {
        let privacy;
        try { privacy = await call('getPrivacySetting'); } catch (_) { /* Keep permission recovery bounded. */ }
        if (privacy && privacy.needAuthorization) throw failure('PRIVACY_DENIED', '尚未同意隐私保护指引，请稍后重试');
      }
      const current = await albumSetting(options);
      const system = systemDenied() || reason.code === 'SYSTEM_PERMISSION' || current['scope.writePhotosAlbum'] === true;
      if (recovered.has(system)) throw reason;
      await recoverPermission(system, options); recovered.add(system);
    }
  }
}

async function shareFile(file, options = {}) {
  await verifyMedia(file, options);
  if (typeof wx.shareFileMessage !== 'function') throw failure('SHARE_UNSUPPORTED', '当前微信不支持文件导出，请升级微信');
  try { await call('shareFileMessage', { filePath: file.path, fileName: file.name }); }
  catch (problem) {
    if (/cancel/i.test(problem && (problem.errMsg || problem.message) || '')) throw failure('CANCELLED', '已取消导出');
    throw failure('SHARE_FAILED', '无法导出文件，请重试');
  }
}

module.exports = { saveImages, chooseImages, shareImage, saveVideo, shareFile };
