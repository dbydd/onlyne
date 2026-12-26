import { OnlyneError } from '@onlyne/lib';
import { acceptsBearer, bearer, GATEWAY_PATH, localRequest } from '@onlyne/node-host';
import type { McpServerConfig } from './config.ts';
import { createOnlyneHost, localUrl, type OnlyneHostOptions } from './node.ts';
import { createOnlyneMcpServer } from './server.ts';
import { createManagement, USER_ROOT } from './management.ts';
import { t } from './server-text.ts';

const loopback = new Set(['localhost', '127.0.0.1', '::1']);
export const CHAT_PATH = '/mcp/chat';
export const USER_PATH = '/mcp/user';

export async function startBoardGateway(config: McpServerConfig, options: OnlyneHostOptions & { mcpToken?: string; userToken?: string } = {}) {
  if (!loopback.has(config.server.bind)) throw new OnlyneError('invalid_request', 'MCP must bind to loopback.');
  const authorization = bearer(options.mcpToken);
  const userAuthorization = bearer(options.userToken) ?? authorization;
  let route: (request: Request) => Promise<Response> = async () => new Response(t('startup.pending'), { status: 503 });
  const http = Bun.serve({ hostname: config.server.bind, port: config.server.port, idleTimeout: 0,
    fetch: request => route(request) });
  const actual = { ...config, server: { ...config.server, port: http.port! } };
  const host = await createOnlyneHost(actual, options).catch(error => { void http.stop(true); throw error; });
  const { node, board } = host;
  const url = localUrl(actual.server);
  const endpoints = { chat: url + CHAT_PATH, user: url + USER_PATH, gateway: url + GATEWAY_PATH };
  const handlers = new Map<string, ReturnType<typeof createOnlyneMcpServer>>();
  const management = createManagement(host, { endpoints,
    auth: { chat: !!authorization, user: !!userAuthorization, gateway: !!options.gatewayToken },
  });
  const detach = host.directory.onChange(() => management.notify.resourceUpdated(USER_ROOT));
  route = async request => {
    const { pathname, search } = new URL(request.url);
    if (pathname === GATEWAY_PATH && host.network) return host.network.fetch(request);
    if (pathname.startsWith('/onlyne/v3/') && node.keys.enabled) return node.fetch(request);
    if (!localRequest(request, actual.server.port)) return new Response(null, { status: 403 });
    if ((pathname !== CHAT_PATH && pathname !== USER_PATH) || search) return new Response(null, { status: 404 });
    const credential = pathname === USER_PATH ? userAuthorization : authorization;
    if (credential && !acceptsBearer(request, credential)) {
      return new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Bearer realm="onlyne"' } });
    }
    if (pathname === USER_PATH) return management.fetch(request);
    let role = '';
    if (request.headers.has('Onlyne-Role')) {
      try {
        const selected = decodeURIComponent(request.headers.get('Onlyne-Role')!);
        role = request.method === 'POST' && request.headers.get('content-type')?.split(';')[0]?.trim() === 'application/json'
          ? await host.directory.use(selected) : board.role(selected);
      } catch (error) {
        const code = error instanceof OnlyneError ? error.error.code : undefined;
        return new Response(null, { status: code === 'forbidden' ? 403 : code === 'conflict' ? 409 : 400 });
      }
      if (!board.agents(true).includes(role)) return new Response(null, { status: 403 });
    }
    let handler = handlers.get(role);
    if (!handler) {
      handler = createOnlyneMcpServer(host, role || undefined, error => options.log?.('onlyne.mcp.error', { error: error.message }));
      handlers.set(role, handler);
    }
    return handler.fetch(request);
  };
  const stop = new AbortController();
  let refreshAfter = 0;
  let pass: Promise<void> | undefined;
  async function maintain() {
    if (node.keys.enabled && Date.now() >= refreshAfter) {
      refreshAfter = Date.now() + 30_000;
      await Promise.all((config.peers ?? []).map(async seed => {
        try { await node.discovery.observe(seed, 'bootstrap', undefined, AbortSignal.any([stop.signal, AbortSignal.timeout(5000)])); }
        catch (error) { options.log?.('onlyne.discovery.failed', { seed, error: String(error) }); }
      }));
      await Promise.all((config.trust_seeds ?? []).map(async pin => {
        try {
          const entry = await node.trust.entry(pin.node_id);
          if (!entry || entry.state === 'pending' && !entry.local_approved) {
            await node.trust.request(node.auth, pin.node_id, pin.fingerprint);
          }
        } catch (error) { options.log?.('onlyne.board.pairing', { node: pin.node_id, error: String(error) }); }
      }));
    }
    if (!stop.signal.aborted) await board.maintain();
  }
  function tick() {
    pass ??= maintain().catch(error => options.log?.('onlyne.board.sync', { error: String(error) }))
      .finally(() => { pass = undefined; });
    return pass;
  }
  const timer = setInterval(tick, 10_000);
  void tick();
  return {
    host, url, endpoints, endpoint: host.network ? endpoints.gateway : actual.server.public_url ?? url + '/onlyne/v3',
    async close() {
      if (stop.signal.aborted) return;
      stop.abort();
      detach();
      clearInterval(timer);
      await Promise.all([management, ...handlers.values()].map(handler => handler.close()));
      await http.stop(true);
      await pass;
      await host.stop();
    },
  };
}
