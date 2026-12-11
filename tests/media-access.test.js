const test = require('node:test');
const assert = require('node:assert/strict');
const loadMedia = require('./helpers/media-access');

function setup() {
  const calls = [];
  const state = { active: true, album: undefined, system: 'not determined' };
  const wx = {
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': state.album } }),
    getAppAuthorizeSetting: () => ({ albumAuthorized: state.system }),
    showModal: (args) => { calls.push('prompt'); args.success({ confirm: true }); },
    openSetting: (args) => { calls.push('mini-settings'); state.album = true; args.success({ authSetting: { 'scope.writePhotosAlbum': true } }); },
    openAppAuthorizeSetting: (args) => { calls.push('system-settings'); state.system = 'authorized'; args.success({}); },
    saveImageToPhotosAlbum: (args) => { calls.push(args.filePath); args.success({}); },
    chooseMedia: (args) => args.success({ tempFiles: [{ tempFilePath: '/selected.jpg' }] }),
  };
  const safety = { assertReady() {}, async checkImages() { throw Object.assign(new Error('not approved'), { code: 'UNVERIFIED' }); } };
  const media = loadMedia(wx, safety);
  const options = { isActive: () => state.active, assertReady() {} };
  return { media, wx, calls, state, options, safety };
}
const images = [{ path: '/one.jpg' }, { path: '/two.jpg' }];

test('expired approval is renewed before saving, and renewal alone cannot bypass the final assertion', async () => {
  const f = setup(); let valid = false;
  f.safety.assertReady = () => { if (!valid) throw Object.assign(new Error('expired'), { code: 'UNVERIFIED' }); };
  f.safety.checkImages = async () => { f.calls.push('moderation'); valid = true; };
  await f.media.saveImages(images, f.options);
  assert.deepEqual(f.calls, ['moderation', '/one.jpg', '/two.jpg']);
  valid = false; f.calls.length = 0;
  f.safety.checkImages = async () => { f.calls.push('still-pending'); };
  await assert.rejects(f.media.saveImages(images, f.options), { code: 'UNVERIFIED' });
  assert.deepEqual(f.calls, ['still-pending']);
});

test('leaving while renewing approval cancels export and exposes an aborted signal', async () => {
  const f = setup(); let signal;
  f.safety.assertReady = () => { throw Object.assign(new Error('expired'), { code: 'UNVERIFIED' }); };
  f.safety.checkImages = async (_, options) => { signal = options.signal; f.state.active = false; };
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'CANCELLED' });
  assert.equal(signal.aborted, true);
  assert.deepEqual(f.calls, []);
});

test('an optional page check cannot bypass the central approval gate for saving or sharing', async () => {
  const f = setup();
  f.safety.assertReady = () => { throw Object.assign(new Error('review pending'), { code: 'UNVERIFIED' }); };
  f.wx.showShareImageMenu = () => f.calls.push('share');
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'UNVERIFIED' });
  await assert.rejects(f.media.saveImages(images, f.options), { code: 'UNVERIFIED' });
  assert.deepEqual(f.calls, []);
});

test('approval expiring while album permissions are open prevents the native write', async () => {
  const f = setup(); f.state.album = false;
  f.wx.openSetting = (args) => {
    f.safety.assertReady = () => { throw Object.assign(new Error('expired'), { code: 'UNVERIFIED' }); };
    args.success({ authSetting: { 'scope.writePhotosAlbum': true } });
  };
  await assert.rejects(f.media.saveImages(images, f.options), { code: 'UNVERIFIED' });
  assert.deepEqual(f.calls, ['prompt']);
});

test('image sharing opens the native menu with the local file and never needs album permission', async () => {
  const f = setup(); f.state.album = false; f.state.system = 'denied';
  let shared;
  f.wx.showShareImageMenu = (args) => { shared = args; args.success({}); };
  await f.media.shareImage(images[1], f.options);
  assert.equal(shared.path, '/two.jpg');
  assert.equal(shared.entrancePath, 'pages/index/index');
  assert.equal(shared.needShowEntrance, true);
  assert.deepEqual(f.calls, []);
});

test('share cancellation, unsupported clients and native failures have distinct outcomes', async () => {
  const f = setup();
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'SHARE_UNSUPPORTED' });
  for (const [message, code] of [['showShareImageMenu:fail cancel', 'CANCELLED'], ['file does not exist', 'SHARE_FAILED']]) {
    f.wx.showShareImageMenu = (args) => args.fail({ errMsg: message });
    await assert.rejects(f.media.shareImage(images[0], f.options), { code });
  }
  f.wx.canIUse = () => false;
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'SHARE_UNSUPPORTED' });
  assert.deepEqual(f.calls, []);
});

test('unavailable results and inactive pages never open a share menu', async () => {
  const f = setup(); let calls = 0;
  f.wx.showShareImageMenu = () => { calls += 1; };
  await assert.rejects(f.media.shareImage(images[0], { ...f.options, assertReady() { throw new Error('File unavailable'); } }), /File unavailable/);
  f.state.active = false;
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'CANCELLED' });
  assert.equal(calls, 0);
});

for (const code of ['CLOUD_EXPIRED', 'UNAVAILABLE', 'TIMEOUT', 'REJECTED', 'REVIEW']) {
  test(`${code} cannot reach native album or image-share APIs`, async () => {
    const f = setup();
    let nativeCalls = 0;
    f.safety.assertReady = () => { throw Object.assign(new Error('approval expired'), { code: 'UNVERIFIED' }); };
    f.safety.checkImages = async () => { throw Object.assign(new Error(['REJECTED', 'REVIEW'].includes(code) ? '内容含违规信息' : '内容检测未完成'), { code }); };
    f.wx.getSetting = () => { nativeCalls += 1; };
    f.wx.showShareImageMenu = () => { nativeCalls += 1; };
    await assert.rejects(f.media.saveImages(images, f.options), { code });
    await assert.rejects(f.media.shareImage(images[0], f.options), { code });
    assert.equal(nativeCalls, 0);
  });
}

test('first album save lets WeChat request permission; granted saves never open settings', async () => {
  for (const granted of [undefined, true]) {
    const f = setup(); f.state.album = granted;
    assert.equal(await f.media.saveImages(images, f.options), 2);
    assert.deepEqual(f.calls, ['/one.jpg', '/two.jpg']);
  }
});

test('a throwing progress observer cannot turn a successful native save into failure or a duplicate', async () => {
  const f = setup();
  const count = await f.media.saveImages(images, { ...f.options, onSaved() { throw new Error('view detached'); } });
  assert.equal(count, 2);
  assert.deepEqual(f.calls, ['/one.jpg', '/two.jpg']);
});

test('expired temporary files use the persistent copy only after its own moderation approval', async () => {
  const f = setup();
  const backup = { path: '/data/history.png', width: 1, height: 1, size: 10 };
  f.wx.getFileSystemManager().access = (args) => args.path === backup.path ? args.success({}) : args.fail({});
  let approved = false;
  f.safety.assertReady = (items) => {
    assert.equal(items[0].path, backup.path);
    if (!approved) throw Object.assign(new Error('needs moderation'), { code: 'NOT_CHECKED' });
  };
  f.safety.checkImages = async (items) => { assert.equal(items[0].path, backup.path); f.calls.push('moderation'); approved = true; };
  const media = loadMedia(f.wx, f.safety, { async findBackup() { return backup; } });
  assert.equal(await media.saveImages([images[0]], f.options), 1);
  assert.deepEqual(f.calls, ['moderation', backup.path]);
  f.calls.length = 0; approved = false;
  f.safety.checkImages = async () => { throw Object.assign(new Error('内容含违规信息'), { code: 'REJECTED' }); };
  await assert.rejects(media.saveImages([images[0]], f.options), { code: 'REJECTED' });
  assert.deepEqual(f.calls, []);
});

test('a missing local file without a backup never reaches permissions or native export', async () => {
  const f = setup();
  f.wx.getFileSystemManager().access = (args) => args.fail({});
  f.wx.getSetting = () => f.calls.push('permission');
  f.wx.showShareImageMenu = () => f.calls.push('share');
  await assert.rejects(f.media.saveImages(images, f.options), { code: 'FILE_MISSING' });
  await assert.rejects(f.media.shareImage(images[0], f.options), { code: 'FILE_MISSING' });
  assert.deepEqual(f.calls, []);
});

test('previous denial opens mini program settings and continues only after authorization', async () => {
  const f = setup(); f.state.album = false;
  await f.media.saveImages(images, f.options);
  assert.deepEqual(f.calls, ['prompt', 'mini-settings', '/one.jpg', '/two.jpg']);
});

test('numeric WeChat permission denial is recoverable without an English error message', async () => {
  const f = setup();
  const save = f.wx.saveImageToPhotosAlbum;
  f.wx.saveImageToPhotosAlbum = (args) => {
    f.wx.saveImageToPhotosAlbum = save;
    args.fail({ errno: 103 });
  };
  await f.media.saveImages(images, f.options);
  assert.deepEqual(f.calls, ['prompt', 'mini-settings', '/one.jpg', '/two.jpg']);
});

test('combined privacy and album denial does not send a user to the wrong settings', async () => {
  const f = setup();
  f.wx.saveImageToPhotosAlbum = (args) => args.fail({ errno: 103 });
  f.wx.getPrivacySetting = (args) => args.success({ needAuthorization: true });
  await assert.rejects(f.media.saveImages(images, f.options), (error) => error.code === 'PRIVACY_DENIED');
  assert.deepEqual(f.calls, []);
});

test('system denial opens WeChat system settings, including Android native permission failures', async () => {
  for (const detected of [true, false]) {
    const f = setup(); f.state.album = true;
    if (detected) f.state.system = 'denied';
    else {
      const save = f.wx.saveImageToPhotosAlbum;
      f.wx.saveImageToPhotosAlbum = (args) => {
        f.wx.saveImageToPhotosAlbum = save;
        args.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth denied' });
      };
    }
    await f.media.saveImages(images, f.options);
    assert.deepEqual(f.calls, ['prompt', 'system-settings', '/one.jpg', '/two.jpg']);
  }
});

test('first native denial recovers and retries only the unsaved image in a batch', async () => {
  const f = setup(); let denied = false;
  f.wx.saveImageToPhotosAlbum = (args) => {
    if (args.filePath === '/two.jpg' && !denied) {
      denied = true; f.state.album = false;
      args.fail({ errMsg: 'saveImageToPhotosAlbum:fail auth deny' });
    } else { f.calls.push(args.filePath); args.success({}); }
  };
  const saved = [];
  await f.media.saveImages(images, { ...f.options, onSaved: (count) => saved.push(count) });
  assert.deepEqual(f.calls, ['/one.jpg', 'prompt', 'mini-settings', '/two.jpg']);
  assert.deepEqual(saved, [1, 2]);
});

test('denying settings, leaving scope disabled, or leaving system permission off never saves', async () => {
  for (const kind of ['cancel', 'mini', 'system']) {
    const f = setup(); f.state.album = false;
    if (kind === 'cancel') f.wx.showModal = (args) => args.success({ confirm: false });
    if (kind === 'mini') f.wx.openSetting = (args) => args.success({ authSetting: {} });
    if (kind === 'system') {
      f.state.album = true; f.state.system = 'denied';
      f.wx.openAppAuthorizeSetting = (args) => args.success({});
    }
    await assert.rejects(f.media.saveImages(images, f.options), (error) => error.mediaAccess && /PERMISSION/.test(error.code));
    assert.ok(!f.calls.includes('/one.jpg'));
  }
});

test('privacy denial and undeclared privacy APIs are distinct and never open permission settings', async () => {
  for (const [failure, code] of [
    [{ errno: 104 }, 'PRIVACY_DENIED'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail privacy permission is not authorized' }, 'PRIVACY_DENIED'],
    [{ errMsg: 'saveImageToPhotosAlbum:fail appid privacy api banned' }, 'PRIVACY_CONFIG'],
  ]) {
    const f = setup(); f.wx.saveImageToPhotosAlbum = (args) => args.fail(failure);
    await assert.rejects(f.media.saveImages(images, f.options), (error) => error.code === code);
    assert.deepEqual(f.calls, []);
  }
});

test('leaving during a permission dialog prevents opening settings or saving', async () => {
  const f = setup(); f.state.album = false;
  f.wx.showModal = (args) => { f.state.active = false; args.success({ confirm: true }); };
  await assert.rejects(f.media.saveImages(images, f.options), (error) => error.code === 'CANCELLED');
  assert.deepEqual(f.calls, []);
});

test('approval expires during settings without writing an image', async () => {
  const f = setup(); f.state.album = false; let valid = true;
  const open = f.wx.openSetting;
  f.wx.openSetting = (args) => { valid = false; open(args); };
  f.options.assertReady = () => { if (!valid) throw Object.assign(new Error('expired'), { code: 'UNVERIFIED' }); };
  await assert.rejects(f.media.saveImages(images, f.options), (error) => error.code === 'UNVERIFIED' && !error.mediaAccess);
  assert.ok(!f.calls.includes('/one.jpg'));
});

test('album storage errors report partial progress without retry or extra permission prompts', async () => {
  const f = setup(); let saved = 0;
  f.wx.saveImageToPhotosAlbum = (args) => {
    if (args.filePath === '/two.jpg') args.fail({ errMsg: 'saveImageToPhotosAlbum:fail disk full' });
    else args.success({});
  };
  await assert.rejects(f.media.saveImages(images, { ...f.options, onSaved: (count) => { saved = count; } }), (error) => error.code === 'MEDIA_FAILED');
  assert.equal(saved, 1);
  assert.deepEqual(f.calls, []);
});

test('image selection retains normal paths and distinguishes cancellation, privacy, and permission errors', async () => {
  const f = setup();
  assert.deepEqual(Array.from(await f.media.chooseImages(1, f.options)), ['/selected.jpg']);
  for (const [message, code] of [['chooseMedia:fail cancel', 'CANCELLED'], ['chooseMedia:fail privacy permission', 'PRIVACY_DENIED'], ['chooseMedia:fail auth denied', 'MEDIA_PERMISSION']]) {
    f.wx.chooseMedia = (args) => args.fail({ errMsg: message });
    await assert.rejects(f.media.chooseImages(1, f.options), (error) => error.code === code);
  }
});
