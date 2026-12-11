const assert = require('node:assert/strict');
const automator = require('miniprogram-automator');
const config = require('../miniprogram/config/content-safety');

async function main() {
  assert.notEqual(config.backend, 'server', 'Current backend is self-hosted; run npm run check:server');
  assert.ok(config.env, 'Configure miniprogram/config/content-safety.js first');
  const app = await automator.connect({ wsEndpoint: process.env.WECHAT_AUTOMATION_ENDPOINT || 'ws://127.0.0.1:9420' });
  try {
    const result = await app.evaluate(async () => {
      const application = getApp();
      if (Object.keys(application).some((name) => /Smoke|__releaseCloud|__workflow.*Original/.test(name))) {
        throw new Error('Recompile the mini program to remove test substitutes before checking the real cloud');
      }
      const safety = require('utils/content-safety.js');
      const settings = require('config/content-safety.js');
      if (!safety.initialize()) return { code: 'CLIENT_NOT_CONFIGURED' };
      try {
        const response = await wx.cloud.callFunction({ name: settings.functionName, data: { action: 'prepare' } });
        const task = response.result || {};
        if (task.status !== 'ready' || !task.taskId) return { env: settings.env, functionName: settings.functionName, status: task.status, code: task.code || 'INVALID_RESPONSE' };
        // A readiness probe never uploads a photo; cancel its empty task immediately.
        const cancellation = await wx.cloud.callFunction({ name: settings.functionName, data: { action: 'abandon', taskId: task.taskId } });
        return { env: settings.env, functionName: settings.functionName, status: task.status, cleanup: cancellation.result && cancellation.result.code };
      } catch (error) {
        return { env: settings.env, code: 'CLOUD_CALL_FAILED', errCode: error.errCode };
      }
    });
    console.log(JSON.stringify(result, null, 2));
    assert.equal(result.env, config.env, 'Recompile the mini program to load the configured environment');
    assert.equal(result.functionName, config.functionName, 'Recompile the mini program to load the configured function');
    assert.equal(result.status, 'ready', `Cloud is not ready: ${result.code || 'unknown'}`);
    assert.equal(result.cleanup, 'CANCELLED', 'The empty readiness task was not cancelled');
    console.log('Cloud readiness passed. Real image callbacks and device album access still require verification.');
  } finally { await app.disconnect(); }
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
