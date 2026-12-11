const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { readConfig, CALLBACK_PATH, UPSTREAM } = require('../server/content-safety/server');
const { handleHttp, signature } = require('../cloudfunctions/imgSecCheck/wechat-callback');

test('VM configuration probe verifies both real crypto contracts without creating a media callback', async () => {
  const shell = fs.readFileSync(path.join(__dirname, '../server/content-safety/configure.sh'), 'utf8');
  const script = shell.split("node <<'NODE'\n")[1].split('\nNODE')[0];
  const config = readConfig({ LIGHTPIC_APPID: 'wx1234567890abcdef', LIGHTPIC_CALLBACK_TOKEN: 'testOnlyToken',
    LIGHTPIC_CALLBACK_AES_KEY: Buffer.alloc(32, 7).toString('base64').slice(0, 43) });
  for (const mismatch of [null, 'token', 'aesKey']) {
    const receiver = { ...config, callbackConfigured: true };
    if (mismatch === 'token') receiver.token = 'differentTestToken';
    if (mismatch === 'aesKey') receiver.aesKey = Buffer.alloc(32, 9).toString('base64').slice(0, 43);
    const messages = [], requests = [], output = [];
    const processState = {};
    await vm.runInNewContext(script, {
      Buffer, URLSearchParams, AbortSignal,
      process: processState,
      console: { log: (line) => output.push(line), error: (line) => output.push(line) },
      require(name) {
        if (name === 'node:crypto') return require('node:crypto');
        if (name === './server/content-safety/server') return { readConfig: () => config, CALLBACK_PATH, UPSTREAM };
        if (name === './cloudfunctions/imgSecCheck/wechat-callback') return { signature };
        throw new Error('Unexpected dependency');
      },
      async fetch(url, options = {}) {
        const parsed = new URL(url);
        const target = parsed.origin + parsed.pathname;
        assert.ok([`http://127.0.0.1:8080${CALLBACK_PATH}`, UPSTREAM].includes(target));
        if (options.method === 'POST') assert.equal(options.redirect, 'error');
        requests.push(options.method || 'GET');
        const result = await handleHttp({ httpMethod: options.method || 'GET',
          queryStringParameters: Object.fromEntries(parsed.searchParams), body: options.body },
        receiver, (payload) => messages.push(payload));
        return new Response(result.body, { status: result.statusCode });
      },
    });
    if (mismatch) assert.equal(processState.exitCode, 1);
    else {
      assert.equal(processState.exitCode, undefined);
      assert.deepEqual(requests, ['GET', 'POST']);
      assert.equal(messages.length, 1);
      assert.equal(messages[0].action, 'LightPicConfigCheck');
      assert.notEqual(messages[0].Event, 'wxa_media_check');
    }
    assert.ok(!output.join('\n').includes(config.token));
    assert.ok(!output.join('\n').includes(config.aesKey));
  }
});
