const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { TASKS, TTL, MAX_BYTES } = require('../../cloudfunctions/imgSecCheck/service');

const TERMINAL = new Set(['pass', 'reject', 'review', 'error']);
function failure(code = 'INVALID_FILE') { return Object.assign(new Error(code), { code }); }

function createFiles({ config, store, now = Date.now }) {
  const directory = path.join(config.dataDir, 'media');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const fileId = (id) => `local://${id}`;
  function idOf(value) {
    const match = /^local:\/\/([a-f0-9]{32})$/.exec(value || '');
    if (!match) throw failure();
    return match[1];
  }
  function validateFile(value, task) { if (idOf(value) !== task._id) throw failure(); }
  const filename = (id) => path.join(directory, `${id}.jpg`);
  async function beginUpload(id, owner) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw failure();
    const nonce = crypto.randomBytes(16).toString('hex');
    let existing = false;
    await store.mutate(TASKS, id, (task) => {
      if (!task || task.owner !== owner || task.expiresAt <= now()) throw failure('NOT_FOUND');
      if (task.status !== 'ready') throw failure();
      if (task.fileHash) { existing = true; return task; }
      if (task.uploadNonce && task.uploadExpiresAt > now()) throw failure('RATE_LIMITED');
      // Register the file before accepting bytes so process exits cannot strand an unowned upload.
      return { ...task, fileID: fileId(id), cleaned: false, uploadNonce: nonce, uploadExpiresAt: now() + 60000 };
    });
    return { id, owner, nonce, existing, fileID: fileId(id), temporary: path.join(directory, `${id}.${nonce}.part`) };
  }
  async function cancelUpload(upload) {
    await fsp.rm(upload.temporary, { force: true });
    await store.mutate(TASKS, upload.id, (task) => task && task.uploadNonce === upload.nonce
      ? { ...task, uploadNonce: '', uploadExpiresAt: 0 } : task);
  }
  async function finishUpload(upload, bytes) {
    if (upload.existing) return { fileID: upload.fileID };
    try {
      if (!Buffer.isBuffer(bytes) || bytes.length < 5) throw failure('INVALID_IMAGE');
      if (bytes.length > MAX_BYTES) throw failure('TOO_LARGE');
      if (bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255 || bytes.at(-2) !== 255 || bytes.at(-1) !== 217) throw failure('INVALID_IMAGE');
      const entries = await fsp.readdir(directory);
      const sizes = await Promise.all(entries.map((name) => fsp.stat(path.join(directory, name)).then((value) => value.size).catch(() => 0)));
      const space = await fsp.statfs(directory);
      if (entries.length >= 256 || sizes.reduce((sum, value) => sum + value, 0) + bytes.length > (config.storageBytes || 512 * 1024 * 1024)
        || Number(space.bavail) * Number(space.bsize) < bytes.length + 64 * 1024 * 1024) throw failure('RATE_LIMITED');
      const hash = crypto.createHash('sha256').update(bytes).digest('hex');
      await fsp.writeFile(upload.temporary, bytes, { flag: 'wx', mode: 0o600 });
      await store.mutate(TASKS, upload.id, (task) => {
        if (!task || task.owner !== upload.owner || task.status !== 'ready' || task.expiresAt <= now()
          || task.uploadNonce !== upload.nonce || task.uploadExpiresAt <= now()) throw failure('CANCELLED');
        fs.renameSync(upload.temporary, filename(upload.id));
        return { ...task, fileHash: hash, fileSize: bytes.length, uploadNonce: '', uploadExpiresAt: 0 };
      });
      return { fileID: upload.fileID };
    } finally { await cancelUpload(upload); }
  }
  function mac(id, expires, hash) {
    return crypto.createHmac('sha256', config.mediaKey).update(`${id}:${expires}:${hash}`).digest('hex');
  }
  async function metadata(id) {
    if (!/^[a-f0-9]{32}$/.test(id)) throw failure();
    const task = await store.get(TASKS, id);
    if (!task || task.expiresAt <= now() || task.cleaned || TERMINAL.has(task.status) || !/^[a-f0-9]{64}$/.test(task.fileHash || '')) throw failure('NOT_FOUND');
    const info = await fsp.stat(filename(id));
    if (!info.isFile() || info.size !== task.fileSize || info.size <= 0 || info.size > MAX_BYTES) throw failure('INVALID_IMAGE');
    return { task, path: filename(id), size: info.size };
  }
  async function signedUrl(value) {
    const id = idOf(value);
    const { task } = await metadata(id);
    const expires = now() + 3600000;
    const query = new URLSearchParams({ expires: String(expires), signature: mac(id, expires, task.fileHash) });
    return `${config.publicOrigin}/content-safety/media/${id}.jpg?${query}`;
  }
  async function resolveMedia(url) {
    const match = /^\/content-safety\/media\/([a-f0-9]{32})\.jpg$/.exec(url.pathname);
    const expires = url.searchParams.get('expires') || '', signature = url.searchParams.get('signature') || '';
    if (!match || !/^\d{13}$/.test(expires) || !/^[a-f0-9]{64}$/.test(signature)
      || Number(expires) <= now() || Number(expires) > now() + 3600000) throw failure();
    const result = await metadata(match[1]);
    const expected = mac(match[1], Number(expires), result.task.fileHash);
    if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) throw failure();
    return result;
  }
  async function deleteFile({ fileList }) {
    const results = [];
    for (const value of fileList) {
      try {
        const id = idOf(value);
        for (const name of await fsp.readdir(directory)) {
          if (name === `${id}.jpg` || new RegExp(`^${id}\\.[a-f0-9]{32}\\.part$`).test(name)) await fsp.rm(path.join(directory, name), { force: true });
        }
        results.push({ fileID: value, status: 0 });
      } catch (_) { results.push({ fileID: value, status: -1 }); }
    }
    return { fileList: results };
  }
  async function cleanupOrphans() {
    for (const name of await fsp.readdir(directory)) {
      const match = /^([a-f0-9]{32})(?:\.jpg|\.[a-f0-9]{32}\.part)$/.exec(name);
      if (!match) continue;
      const target = path.join(directory, name);
      const info = await fsp.stat(target).catch(() => null);
      if (!info || info.mtimeMs > now() - TTL) continue;
      const task = await store.get(TASKS, match[1]);
      if (!task || task.expiresAt <= now() || TERMINAL.has(task.status)) await fsp.rm(target, { force: true });
    }
  }
  return { beginUpload, finishUpload, cancelUpload, validateFile, deleteFile, resolveMedia, cleanupOrphans,
    async getTempFileURL({ fileList }) {
      return { fileList: await Promise.all(fileList.map(async ({ fileID }) => ({ fileID, status: 0, tempFileURL: await signedUrl(fileID) }))) };
    },
    async inspect(value) {
      const url = new URL(value);
      if (url.origin !== config.publicOrigin) throw failure();
      return (await resolveMedia(url)).size;
    },
  };
}

module.exports = { createFiles };
