const test = require('node:test');
const assert = require('node:assert/strict');
const loadMedia = require('./helpers/media-access');

function setup() {
  const state = { verified: 0, saves: 0, files: 0, album: true, active: true };
  const wx = {
    getSetting: (args) => args.success({ authSetting: { 'scope.writePhotosAlbum': state.album } }),
    saveVideoToPhotosAlbum: (args) => { state.saves++; args.success({}); },
    shareFileMessage: (args) => { state.files++; state.file = args; args.success({}); },
    showModal: (args) => args.success({ confirm: true }),
    openSetting: (args) => { state.album = true; if (state.onSettings) state.onSettings(); args.success({ authSetting: { 'scope.writePhotosAlbum': true } }); },
  };
  const media = loadMedia(wx);
  const options = { isActive: () => state.active, assertReady: async () => { state.verified++; if (state.blocked) throw Object.assign(new Error('blocked'), { code: state.blocked }); } };
  return { state, wx, media, options };
}
const file = { path: 'wxfile://video.mp4', name: 'output.mp4' };

test('motion delivery requires an explicit valid approval and never falls back to a static image API', async () => {
  const f = setup();
  await assert.rejects(f.media.saveVideo(file), { code: 'UNVERIFIED' });
  await assert.rejects(f.media.shareFile(file), { code: 'UNVERIFIED' });
  for (const outcome of ['UNVERIFIED','REJECTED','REVIEW','UNAVAILABLE','TIMEOUT','FILE_CHANGED']) {
    f.state.blocked = outcome;
    await assert.rejects(f.media.saveVideo(file,f.options), { code: outcome });
    await assert.rejects(f.media.shareFile(file,f.options), { code: outcome });
  }
  assert.equal(f.state.saves,0); assert.equal(f.state.files,0);
});

test('MP4 saving repeats validation after permission recovery and leaving the page blocks writes', async () => {
  const f = setup(); f.state.album = false;
  await f.media.saveVideo(file,f.options);
  assert.equal(f.state.saves,1); assert.equal(f.state.verified,2);
  f.state.album = false; f.state.onSettings = () => { f.state.active = false; };
  await assert.rejects(f.media.saveVideo(file,f.options), { code: 'CANCELLED' });
  assert.equal(f.state.saves,1);
});

test('file export uses the original GIF filename and cancellation preserves the result', async () => {
  const f = setup(), gif = { path: 'wxfile://animation.gif', name: 'output.gif' };
  await f.media.shareFile(gif, f.options);
  assert.equal(f.state.file.filePath,gif.path); assert.equal(f.state.file.fileName,'output.gif');
  f.wx.shareFileMessage = (args) => args.fail({ errMsg: 'shareFileMessage:fail cancel' });
  await assert.rejects(f.media.shareFile(gif,f.options), { code: 'CANCELLED' });
  assert.equal(f.state.saves,0);
});
