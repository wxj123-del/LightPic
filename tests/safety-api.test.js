const test = require('node:test');
const assert = require('node:assert/strict');
const { createTransport } = require('../miniprogram/utils/safety-api');

const id = 'a'.repeat(32);
function fixture(options = {}) {
  let now = 1000, logins = 0;
  const calls = [], uploads = [];
  const platform = {
    cloud: new Proxy({}, { get() { throw new Error('Self-hosted transport must not use cloud APIs'); } }),
    login(args) { logins += 1; args.success({ code: 'one-time-code' }); },
    request(args) {
      calls.push(args);
      if (args.url.endsWith('/sessions')) args.success({ statusCode: 201, data: { status: 'ready', token: String(logins).repeat(64), expiresIn: 5400 } });
      else if (options.response) args.success(options.response(args));
      else args.success({ statusCode: 201, data: { status: 'ready', taskId: id, cloudPath: `moderation/owner/${id}.jpg` } });
    },
    uploadFile(args) { uploads.push(args); args.success({ statusCode: 200, data: JSON.stringify({ status: 'ready', fileID: `local://${id}` }) }); },
  };
  const request = (api, args, settings = {}) => {
    if (settings.signal?.aborted) return Promise.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }));
    return new Promise((resolve, reject) => api({ ...args, success: resolve, fail: reject }));
  };
  const transport = createTransport({ platform, config: { apiBaseUrl: options.base === undefined ? 'https://images.example.test' : options.base }, now: () => now });
  return { platform, transport, calls, uploads, request, get logins() { return logins; }, advance(ms) { now += ms; } };
}

test('self-hosted transport rejects missing, HTTP and IP endpoints without using cloud services', async () => {
  for (const base of ['', 'http://images.example.test', 'https://43.142.253.7', 'https://images.example.test/path', 'https://user:password@images.example.test']) {
    const f = fixture({ base });
    assert.equal(f.transport.initialize(), false);
    await assert.rejects(f.transport.call('prepare', {}, { request: f.request }), { code: 'UNAVAILABLE' });
    assert.equal(f.calls.length, 0);
  }
});

test('self-hosted transport coalesces login and renews expired memory-only sessions', async () => {
  const f = fixture();
  await Promise.all(Array.from({ length: 5 }, () => f.transport.call('prepare', {}, { request: f.request })));
  assert.equal(f.logins, 1);
  assert.ok(f.calls.filter((call) => !call.url.endsWith('/sessions')).every((call) => call.header.Authorization === 'Bearer ' + '1'.repeat(64)));
  f.advance(5400000);
  await f.transport.call('prepare', {}, { request: f.request });
  assert.equal(f.logins, 2);
});

test('self-hosted transport reauthenticates at most once and never accepts HTTP errors as pass', async () => {
  let attempts = 0;
  const f = fixture({ response: () => ++attempts === 1 ? { statusCode: 401, data: { status: 'error', code: 'UNAUTHORIZED' } }
    : { statusCode: 200, data: { status: 'pending' } } });
  assert.equal((await f.transport.call('status', { taskId: id }, { request: f.request })).status, 'pending');
  assert.equal(f.logins, 2); assert.equal(attempts, 2);
  const bad = fixture({ response: () => ({ statusCode: 503, data: { status: 'pass' } }) });
  await assert.rejects(bad.transport.call('text', { text: 'watermark' }, { request: bad.request }), { code: 'UNAVAILABLE' });
});

test('self-hosted native uploads preserve file paths and normalize late cleanup identifiers', async () => {
  const f = fixture(), late = [];
  const request = async (api, args, options) => {
    const response = await f.request(api, args, options);
    if (args.name === 'file') options.late(response);
    return response;
  };
  const result = await f.transport.upload(`moderation/owner/${id}.jpg`, '/private-sample.jpg', { request, late: (value) => late.push(value) });
  assert.equal(result.fileID, `local://${id}`); assert.equal(late[0].fileID, result.fileID);
  assert.equal(f.uploads[0].filePath, '/private-sample.jpg'); assert.equal(f.uploads[0].name, 'file');
  await f.transport.remove(result.fileID, { request });
  assert.equal(f.calls.at(-1).method, 'DELETE');
  assert.ok(f.calls.at(-1).url.endsWith('/tasks/' + id));
});

test('self-hosted late preparations remain cancellable and an aborted request creates no task', async () => {
  const f = fixture(), late = [];
  const request = async (api, args, options) => {
    if (args.url?.endsWith('/tasks')) {
      options.late({ statusCode: 201, data: { status: 'ready', taskId: id, cloudPath: `moderation/owner/${id}.jpg` } });
      throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
    }
    return f.request(api, args, options);
  };
  await assert.rejects(f.transport.call('prepare', {}, { request, late: (value) => late.push(value) }), { code: 'TIMEOUT' });
  assert.equal(late[0].result.taskId, id);
  const cancelled = fixture();
  await assert.rejects(cancelled.transport.call('prepare', {}, { request: cancelled.request, signal: { aborted: true } }), { code: 'CANCELLED' });
  assert.equal(cancelled.calls.length, 0);
});
