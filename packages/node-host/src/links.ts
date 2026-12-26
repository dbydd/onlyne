import { timingSafeEqual } from 'node:crypto';
import { BOARD_REQUEST_BYTES, OnlyneError, type Failure, type OnlyneNode, type Plugins, type Transport } from '@onlyne/lib';
import { createMcpHandler, McpServer, ProtocolError } from '@modelcontextprotocol/server';
import { z } from 'zod';

const localNames = ['127.0.0.1', '[::1]', 'localhost'];
export function localRequest(request: Request, port: number): boolean {
  const host = request.headers.get('host');
  if (!host || !localNames.some(name => host === name + ':' + port || port === 80 && host === name)) return false;
  const origin = request.headers.get('origin');
  return (!origin || origin === 'http://' + host)
    && !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'x-real-ip'].some(h => request.headers.has(h));
}

/** Reject an explicitly empty or malformed credential before opening the listener. */
export function bearer(token?: string): string | undefined {
  if (token === undefined) return;
  if (!/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw new OnlyneError('invalid_request', 'Invalid bearer token.');
  return 'Bearer ' + token;
}

export function acceptsBearer(request: Request, authorization: string): boolean {
  const supplied = Buffer.from((request.headers.get('authorization') ?? '').replace(/^bearer /i, 'Bearer '));
  const expected = Buffer.from(authorization);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

export type GatewayLinks = Record<string, string>;

/** An operator-supplied address book. No discovery, persisted trust or redirects can change a destination. */
export function parseLinks(value: unknown): GatewayLinks {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new OnlyneError('invalid_request', 'Expected a gateway address map.');
  const links: GatewayLinks = Object.create(null);
  for (const [id, raw] of Object.entries(value)) {
    const url = typeof raw === 'string' ? URL.parse(raw) : null;
    if (!/^[\x21-\x7e]+$/.test(id) || !url || url.username || url.password || url.search || url.hash
      || !['/', GATEWAY_PATH].includes(url.pathname) || (url.protocol !== 'https:' && !(url.protocol === 'http:' && localNames.includes(url.hostname)))) {
      throw new OnlyneError('invalid_request', 'Use an HTTPS or loopback gateway URL without credentials, query or fragment.');
    }
    links[id] = url.origin + GATEWAY_PATH;
  }
  return links;
}


export const GATEWAY_PATH = '/mcp/gateway';
// This per-request binding uses the modern wire revision. The SDK's LATEST_PROTOCOL_VERSION is for legacy initialize.
const REVISION = '2026-07-28';
const ROOT = 'onlyne://gateway';
const metadata = {
  'io.modelcontextprotocol/protocolVersion': REVISION,
  'io.modelcontextprotocol/clientInfo': { name: 'onlyne-gateway', version: '3.2.0' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

/** MCP resource reads and one mutation entry for peer traffic. All destinations come from the host. */
export function directGateway(config: { node: { id: string }; server: { bind: string; port: number } },
  links: GatewayLinks, token?: string) {
  const owner = config.node.id;
  const addresses = new Map(Object.entries(parseLinks(links)));
  const authorization = bearer(token);
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.server.bind) || !/^[\x21-\x7e]+$/.test(owner) || addresses.has(owner)) {
    throw new OnlyneError('invalid_request', 'Use a loopback listener and distinct gateway names.');
  }
  function endpoint(id: string, url: string) {
    const address = parseLinks({ [id]: url })[id]!;
    if (id === owner) throw new OnlyneError('invalid_request', 'Use distinct gateway names.');
    if (!authorization && !localNames.includes(new URL(address).hostname)) {
      throw new OnlyneError('invalid_request', 'Remote connections require a gateway bearer token.');
    }
    return address;
  }
  for (const [id, url] of addresses) endpoint(id, url);
  const resolve: Plugins['resolve'] = async id => {
    const base_url = addresses.get(id);
    if (!base_url) throw new OnlyneError('not_found', 'No configured link to that gateway.');
    return { node_id: id, base_url };
  };
  const principals = new WeakMap<Request, string>();
  const authenticate: Plugins['authenticate'] = async request => {
    const actor = principals.get(request);
    return actor ? { actor } : null;
  };
  let sequence = 0;
  const transport: Transport = {
    async request<T>(target: string, verb: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
      const { base_url } = await resolve(target);
      const read = verb === 'GET';
      if (!read && verb !== 'POST') throw new OnlyneError('invalid_request', 'Unsupported gateway operation.');
      const id = ++sequence;
      const method = read ? 'resources/read' : 'tools/call';
      const name = read ? ROOT + path : 'exchange';
      const params = read ? { uri: name } : { name, arguments: { path, body } };
      try {
        const response = await fetch(base_url, {
          method: 'POST', redirect: 'error', signal: signal ?? AbortSignal.timeout(20_000),
          headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
            'MCP-Protocol-Version': REVISION, 'MCP-Method': method, 'MCP-Name': name,
            'Onlyne-Actor': owner, 'Onlyne-Target': target, ...(authorization ? { Authorization: authorization } : {}) },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params: { ...params, _meta: metadata } }),
        });
        if (!response.ok) throw new OnlyneError('unavailable', 'Gateway returned HTTP ' + response.status + '.');
        const rpc = await response.json() as { id: number; result?: { contents?: { uri: string; text: string }[]; content?: { text: string }[] } };
        const item = read ? rpc.result?.contents?.[0] : rpc.result?.content?.[0];
        if (rpc.id !== id || !item || (read && (!('uri' in item) || item.uri !== name))) throw Error();
        const result = JSON.parse(item.text) as { ok: boolean; value: T; error: Failure };
        if (result.ok === true) return result.value;
        if (result.ok !== false || !result.error?.code) throw Error();
        const error = new OnlyneError(result.error.code, result.error.message, result.error.details);
        error.error.retryable = result.error.retryable;
        throw error;
      } catch (error) {
        if (signal?.aborted) throw signal.reason;
        if (error instanceof OnlyneError) throw error;
        throw new OnlyneError('unavailable', 'The gateway did not answer.');
      }
    },
  };

  function bind(node: OnlyneNode) {
    const handler = createMcpHandler(({ requestInfo }) => {
      const actor = requestInfo!.headers.get('Onlyne-Actor')!;
      const server = new McpServer({ name: 'onlyne-gateway', version: '3.2.0' });
      // Reuse the library's route parsers and admission checks without exposing a generic HTTP proxy.
      async function dispatch(path: string, method: 'GET' | 'POST', body?: unknown) {
        const prefix = 'http://localhost/onlyne/v3';
        const url = new URL(prefix + path);
        if (!/^\/(board|threads|messages|grants|handover|resources|contexts)(?:[/?]|$)/.test(path)
          || url.href !== prefix + path || url.hash || path.includes('/onlyne/v3/') || (path.startsWith('/threads/') && url.pathname.endsWith('/events'))) {
          throw new ProtocolError(-32602, 'Unknown gateway operation.');
        }
        const request = new Request(url, { method, headers: { 'content-type': 'application/json' },
          body: method === 'POST' ? JSON.stringify(body) : undefined, signal: requestInfo!.signal });
        principals.set(request, actor);
        const response = await node.fetch(request);
        const value = await response.json() as { error?: Failure };
        return JSON.stringify(response.ok ? { ok: true, value } : { ok: false, error: value.error });
      }
      server.server.registerCapabilities({ resources: {} });
      server.server.setRequestHandler('resources/list', async () => ({ resources: [] }));
      server.server.setRequestHandler('resources/templates/list', async () => ({ resourceTemplates: node.board
        ? [{ uriTemplate: ROOT + '/board/changes{?after,images}', name: 'Board journal' }] : [] }));
      server.server.setRequestHandler('resources/read', async ({ params: { uri } }) => {
        if (!uri.startsWith(ROOT + '/')) throw new ProtocolError(-32602, 'Invalid gateway URI.');
        const text = await dispatch(uri.slice(ROOT.length), 'GET');
        return { contents: [{ uri, mimeType: 'application/json', text }] };
      });
      server.registerTool('exchange', { description: 'Submit a peer write or change hint.',
        inputSchema: z.strictObject({ path: z.string().max(4096), body: z.record(z.string(), z.unknown()) }) },
      async ({ path, body }) => ({ content: [{ type: 'text', text: await dispatch(path, 'POST', body) }] }));
      return server;
    }, { legacy: 'reject', ...(node.board ? { maxRequestBodySize: BOARD_REQUEST_BYTES } : {}) });
    return {
      close: () => handler.close(),
      async fetch(request: Request) {
        const url = new URL(request.url);
        if (url.pathname !== GATEWAY_PATH || url.search) return new Response(null, { status: 404 });
        if (authorization ? !acceptsBearer(request, authorization) : !localRequest(request, config.server.port) || request.headers.has('authorization')) {
          return new Response(null, { status: authorization ? 401 : 403, headers: authorization ? { 'WWW-Authenticate': 'Bearer realm="onlyne-gateway"' } : {} });
        }
        const actor = request.headers.get('Onlyne-Actor');
        if (!actor || !addresses.has(actor) || request.headers.get('Onlyne-Target') !== owner) return new Response(null, { status: 403 });
        return handler.fetch(request);
      },
    };
  }
  return { authentication: [authorization ? 'bearer' : 'none'], plugins: { authenticate, resolve, transport }, bind,
    endpoint, link(id: string, url: string) { addresses.set(id, endpoint(id, url)); },
    unlink(id: string) { addresses.delete(id); } };
}
