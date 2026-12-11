process.umask(0o077);
const { readConfig } = require('./config');
const { createRuntime } = require('./runtime');
const { createServer } = require('./server');

const log = (entry) => console.log(JSON.stringify(entry));
const config = readConfig();
const runtime = createRuntime({ config, log });
const server = createServer({ runtime, log });
const cleanup = () => runtime.cleanup().catch(() => log({ action: 'cleanup', status: 'error' }));
const timer = setInterval(cleanup, 60000);
timer.unref();
cleanup();
server.listen(Number(process.env.PORT) || 8080, '0.0.0.0', () => log({ action: 'startup', mode: 'standalone', ready: config.ready, missing: config.missing }));
let stopping = false;
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  server.close(async () => {
    try { await runtime.close(); process.exitCode = 0; }
    catch (_) { process.exitCode = 1; }
  });
  setTimeout(() => process.exit(1), 20000).unref();
});
