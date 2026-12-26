#!/usr/bin/env bun
import { createNodeKey } from '@onlyne/node-host';
import { resolveLocale, setLocale } from '@onlyne/node-host/i18n';
import { boardLinks, DEFAULT_NODE_ID, loadConfig } from './config.ts';
import { CHAT_PATH, startBoardGateway } from './gateway.ts';
import { localUrl } from './node.ts';
import { connectStdio } from './stdio.ts';
import { t } from './server-text.ts';

const [mode, ...args] = process.argv.slice(2);
if (mode === 'serve' ? args.length > 1 : mode !== 'stdio' || args.length > 2) {
  console.error(t('cli.usage'));
  process.exit(2);
}
const alias = mode === 'stdio' && (args.length === 2 || !args[0]?.endsWith('.json')) ? args.pop() : undefined;
const config = await loadConfig(args[0]);
setLocale(resolveLocale(config.language));
function log(message: string, fields?: Record<string, unknown>) {
  console.error(JSON.stringify({ at: new Date().toISOString(), message, ...fields }));
}

async function start() {
  const mcpToken = process.env.ONLYNE_MCP_TOKEN;
  if (mode === 'stdio') {
    if (!config.server.port) throw new Error('Use a fixed port for the stdio bridge.');
    return connectStdio(new URL(CHAT_PATH, localUrl(config.server)), mcpToken, alias);
  }
  const signed = !boardLinks(config) && (config.trust_seeds?.length || config.peers?.length || config.board.peers?.length
    || config.board.sources?.length || config.resources?.length || config.server.public_url);
  const keys = signed ? await createNodeKey(config.node.id ?? DEFAULT_NODE_ID) : undefined;
  const gateway = await startBoardGateway(config, { keys, log, mcpToken, userToken: process.env.ONLYNE_USER_TOKEN, gatewayToken: process.env.ONLYNE_GATEWAY_TOKEN });
  const agents = gateway.host.board.agents(true);
  log('onlyne.board.listening', { url: gateway.url, node: gateway.host.config.node.id, agents, mcp: gateway.endpoints, mcp_auth: mcpToken ? 'bearer' : 'local',
    ...(keys ? { endpoint: gateway.endpoint, fingerprint: (await gateway.host.node.keys.describe())?.fingerprint } : {}) });
  return gateway;
}
const service = await start();
const shutdown = async () => { await service.close(); process.exit(0); };
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
