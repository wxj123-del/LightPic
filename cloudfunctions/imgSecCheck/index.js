const cloud = require('wx-server-sdk');
const { createService, createCloudStore, readConfig } = require('./service');
const { handleHttp } = require('./wechat-callback');

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

exports.main = async (event = {}) => {
  let context;
  try {
    context = cloud.getWXContext();
    const config = readConfig(process.env);
    const store = createCloudStore(cloud.database());
    try { await store.recordInvocation(); } catch (error) {
      // A broken budget blocks new client work, but must not strand callbacks or cleanup.
      if (context.OPENID) throw error;
    }
    const service = createService({ cloud, store, config });
    // Only the platform context selects privileged entry points; request fields cannot grant access.
    if (context.OPENID) return await service.client(event, context);
    if (context.SOURCE === 'wx_trigger' && event.Type === 'Timer' && event.TriggerName === 'contentSafetyCleanup') return await service.cleanup(context);
    if (event.httpMethod) return await handleHttp(event, config, service.receiveCallback);
    return { status: 'error', code: 'UNAUTHORIZED', message: '请从小程序内发起检测' };
  } catch (_) {
    if (!(context && context.OPENID) && event && event.httpMethod) return { statusCode: 503, body: 'retry' };
    return { status: 'error', code: 'SERVICE_ERROR', message: '检测服务暂时不可用，请稍后重试' };
  }
};
