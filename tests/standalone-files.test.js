const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createDatabase } = require('../server/standalone/sqlite');
const { createFiles } = require('../server/standalone/files');
const { createCloudStore, createService, TASKS, TTL } = require('../cloudfunctions/imgSecCheck/service');

const jpeg = Buffer.from([255, 216, 255, 224, 1, 2, 255, 217]);
async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'lightpic-files-'));
  const database = createDatabase(path.join(directory, 'safety.sqlite'));
  t.after(async () => { await database.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const config = { ready: true, callbackConfigured: true, appid: 'wx1234567890abcdef', environment: 'self-hosted', dataDir: directory,
    publicOrigin: 'https://images.example.test', mediaKey: 'a'.repeat(64) };
  let time = Date.now();
  const store = createCloudStore(database);
  const files = createFiles({ config, store, now: () => time });
  const cloud = { deleteFile: files.deleteFile, getTempFileURL: files.getTempFileURL,
    openapi: { security: { mediaCheckAsync: async () => ({ errCode: 0, traceId: 'trace-one' }) } } };
  const service = createService({ cloud, store, config, now: () => time, inspect: files.inspect, validateFile: files.validateFile });
  const context = { OPENID: 'owner-one', APPID: config.appid, ENV: config.environment };
  const task = await service.client({ action: 'prepare' }, context);
  return { directory, config, store, files, cloud, service, context, task, advance(ms) { time += ms; } };
}

test('standalone uploads register ownership before bytes, reject cross-user writes and stay immutable', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.files.beginUpload(f.task.taskId, 'other-owner'), { code: 'NOT_FOUND' });
  const upload = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  assert.equal((await f.store.get(TASKS, f.task.taskId)).fileID, upload.fileID);
  await assert.rejects(f.files.beginUpload(f.task.taskId, f.context.OPENID), { code: 'RATE_LIMITED' });
  await f.files.finishUpload(upload, jpeg);
  const repeat = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  assert.equal(repeat.existing, true);
  await f.files.finishUpload(repeat, Buffer.from('replacement'));
  assert.deepEqual(await fs.readFile(path.join(f.directory, 'media', f.task.taskId + '.jpg')), jpeg);
});

test('standalone signed samples expire and authenticated callbacks remove the actual private file', async (t) => {
  const f = await fixture(t);
  const upload = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  await f.files.finishUpload(upload, jpeg);
  const { fileList } = await f.files.getTempFileURL({ fileList: [{ fileID: upload.fileID }] });
  const url = new URL(fileList[0].tempFileURL);
  assert.equal((await f.files.resolveMedia(url)).size, jpeg.length);
  const forged = new URL(url); forged.searchParams.set('signature', '0'.repeat(64));
  await assert.rejects(f.files.resolveMedia(forged));
  assert.equal((await f.service.client({ action: 'submit', taskId: f.task.taskId, fileID: upload.fileID }, f.context)).status, 'pending');
  await f.service.receiveCallback({ MsgType: 'event', Event: 'wxa_media_check', appid: f.config.appid, version: 2, trace_id: 'trace-one', errcode: 0, result: { suggest: 'pass' } });
  assert.equal((await f.service.client({ action: 'status', taskId: f.task.taskId }, f.context)).status, 'pass');
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
  await assert.rejects(f.files.resolveMedia(url));
});

test('standalone cancellation prevents a late upload from publishing a sample', async (t) => {
  const f = await fixture(t);
  const upload = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  await f.service.client({ action: 'abandon', taskId: f.task.taskId }, f.context);
  await assert.rejects(f.files.finishUpload(upload, jpeg), { code: 'CANCELLED' });
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
  assert.equal((await f.store.get(TASKS, f.task.taskId)).status, 'error');
});

test('standalone rejects fake JPEGs, cleans uploads abandoned before submit and removes old orphan parts', async (t) => {
  const f = await fixture(t);
  let upload = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  await assert.rejects(f.files.finishUpload(upload, Buffer.from('not an image')), { code: 'INVALID_IMAGE' });
  upload = await f.files.beginUpload(f.task.taskId, f.context.OPENID);
  await f.files.finishUpload(upload, jpeg);
  const orphan = path.join(f.directory, 'media', 'a'.repeat(32) + '.' + 'b'.repeat(32) + '.part');
  await fs.writeFile(orphan, jpeg);
  await fs.utimes(orphan, new Date(0), new Date(0));
  f.advance(TTL + 1000);
  await f.service.cleanup({ SOURCE: 'wx_trigger', ENV: f.config.environment });
  await f.files.cleanupOrphans();
  assert.deepEqual(await fs.readdir(path.join(f.directory, 'media')), []);
  assert.equal(await f.store.get(TASKS, f.task.taskId), null);
});
