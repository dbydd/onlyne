#!/usr/bin/env bun
import { createLogger, createNodeKey, GATEWAY_PATH, startNodeHost, type NodeHostOptions } from '@onlyne/node-host';
import { resolveLocale, setLocale } from '@onlyne/node-host/i18n';
import { dirname, join } from 'node:path';
import { DEFAULT_WEBHOOK_PATH, loadConfig } from './config.js';
import { createImGateway, nodeClock, type ImGateway } from './index.js';
import { t } from './gateway-text.js';

const PUSH_INTERVAL_MS = 5_000;
/** The local readout path; it is this host's own surface and never a protocol route. */
const STATUS_PATH = '/im/status';

const path = process.argv[2];
if (path === undefined) {
  console.error(t('cli.usage'));
  process.exit(2);
}

const config = await loadConfig(path, process.env);
// The configured language wins over the environment for everything this process prints; the
// logger and the node host below are built after this point so their text follows it too.
setLocale(resolveLocale(config.language));
// On a terminal the TUI owns the screen, so log lines go to the ring it renders and to a file
// beside the store; the ring alone would vanish with the process. ONLYNE_NO_TUI=1 means the
// operator asked for the JSON stream on a real terminal, so stdout stays the log target.
const toStdout = config.links !== undefined || process.env.ONLYNE_NO_TUI === '1' || !(process.stdin.isTTY && process.stdout.isTTY);
const logger = createLogger(toStdout, 200, join(dirname(config.storage_path), 'gateway.log'));
const { log, ring } = logger;
// The advertised endpoint must carry the port the process actually bound, which is only
// known after `Bun.serve` when the configuration asks for port 0.
let handler: (request: Request) => Promise<Response> = async () =>
  new Response(t('startup.pending'), { status: 503 });
const server = Bun.serve({ hostname: config.server.bind, port: config.server.port, fetch: request => handler(request) });
config.server.port = server.port ?? config.server.port;

// Only older discovery-based configurations use a signing key.
const auth = config.links ? { gatewayToken: process.env.ONLYNE_GATEWAY_TOKEN } : { keys: await createNodeKey(config.node.id) };
const gateway: ImGateway = await createImGateway(config, { ...auth, log: logger });
// One channel, one receive path, one port: a webhook channel's callback and the protocol endpoint
// share the bound server, and every other path stays the library's. The QQ gateway socket needs
// no path at all, so a configured `webhook_path` beside it addresses nothing. `/im/status` is the
// host's own readout and answers before either receive path sees the request.
const webhookPath = config.channel.transport === 'websocket'
  ? undefined
  : config.channel.webhook_path ?? DEFAULT_WEBHOOK_PATH;
handler = request => {
  const pathname = new URL(request.url).pathname;
  if (pathname === STATUS_PATH) return gateway.statusReport().then(report => Response.json(report));
  return webhookPath !== undefined && pathname === webhookPath ? gateway.webhook(request) : gateway.fetch(request);
};
gateway.node.client.runMaintenance();
const address = config.server.bind === '::1' ? '[::1]' : config.server.bind;
const endpoint = 'http://' + address + ':' + config.server.port + (config.links ? GATEWAY_PATH : '/onlyne/v3');
// The host's status panel reads the channel's own view; the callback is display text only.
const hostOptions: NodeHostOptions & { status?: () => Promise<string[]> } = {
  node: gateway.node,
  endpoint,
  bind: config.server.bind,
  ...(config.peers === undefined ? {} : { seeds: config.peers }),
  ring,
  log,
  status: () => gateway.statusLines(),
};
const host = await startNodeHost(hostOptions);

const clock = nodeClock();
let timer: unknown;
let stopping = false;
const tick = async (): Promise<void> => {
  if (stopping) return;
  try { await gateway.maintain(); } catch (error) { logger.warn('im.maintain.failed', { error: String(error) }); }
  if (!stopping) timer = clock.setTimer(PUSH_INTERVAL_MS, () => { void tick(); });
};
timer = clock.setTimer(PUSH_INTERVAL_MS, () => { void tick(); });

const shutdown = async (): Promise<void> => {
  if (stopping) return;
  stopping = true;
  clock.clearTimer(timer);
  gateway.node.client.stopMaintenance();
  await host.close();
  await gateway.stop();
  server.stop(true);
  log('im.gateway.stopped', { node: config.node.id });
  process.exit(0);
};
process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
