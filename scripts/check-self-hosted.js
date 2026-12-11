const config = require('../miniprogram/config/content-safety');

(async () => {
  const origin = new URL(process.argv[2] || config.apiBaseUrl || 'https://von1205.site');
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error('Use an HTTP(S) API origin without credentials or a path');
  const probe = origin.origin + (origin.protocol === 'https:' ? '/content-safety' : '');
  const options = { redirect: 'error', signal: AbortSignal.timeout(10000) };
  const health = await fetch(probe + '/healthz', options);
  const data = await health.json();
  if (!health.ok || data.mode !== 'standalone') throw new Error('Server is not running the standalone backend');
  const readiness = await fetch(probe + '/readyz', { ...options, signal: AbortSignal.timeout(10000) });
  const state = await readiness.json();
  console.log(JSON.stringify({ server: origin.origin, mode: data.mode, ready: state.ready,
    missing: Array.isArray(state.missing) ? state.missing : [] }, null, 2));
  if (!readiness.ok || state.ready !== true) process.exitCode = 1;
})().catch(() => { console.error('Self-hosted server check failed. Verify the server, domain and HTTPS configuration.'); process.exitCode = 1; });
