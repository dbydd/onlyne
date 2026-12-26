import { ProtocolError, WebStandardStreamableHTTPServerTransport, type McpServer } from '@modelcontextprotocol/server';
import { BOARD_REQUEST_BYTES } from '@onlyne/lib';

type Session = {
  server: McpServer;
  transport: WebStandardStreamableHTTPServerTransport;
  uris: Set<string>;
  lastRequest: number;
  streaming: boolean;
};

/** 2025 clients subscribe on a session and receive notifications on a separate GET stream.
 * Keep that compatibility state outside the board and outside 2026's per-request handler. */
export function legacySessions(create: () => McpServer, onerror: (error: Error) => void = () => {}) {
  const sessions = new Map<string, Session>();
  const sweep = setInterval(() => {
    for (const [id, session] of sessions) {
      if (!session.streaming && Date.now() - session.lastRequest > 15 * 60_000) {
        sessions.delete(id);
        void session.server.close().catch(onerror);
      }
    }
  }, 60_000);
  sweep.unref();

  async function start(request: Request, parsedBody?: unknown) {
    if (request.method !== 'POST') return new Response(null, { status: 405 });
    if (sessions.size >= 32) return new Response(null, { status: 503 });
    const server = create();
    const uris = new Set<string>();
    const transport = new WebStandardStreamableHTTPServerTransport({
      maxRequestBodySize: BOARD_REQUEST_BYTES,
      sessionIdGenerator: () => crypto.randomUUID(), keepAliveMs: 15_000,
      onsessioninitialized: id => { sessions.set(id, session); },
      onsessionclosed: id => { sessions.delete(id); },
    });
    const session = { server, transport, uris, lastRequest: Date.now(), streaming: false };
    server.server.setRequestHandler('resources/subscribe', async ({ params: { uri } }) => {
      if (uri.length > 2048 || (!uris.has(uri) && uris.size >= 128)) throw new ProtocolError(-32602, 'Subscription limit reached.');
      uris.add(uri);
      return {};
    });
    server.server.setRequestHandler('resources/unsubscribe', async ({ params: { uri } }) => {
      uris.delete(uri);
      return {};
    });
    server.server.onerror = onerror;
    try {
      await server.connect(transport);
      return await transport.handleRequest(request, { parsedBody });
    } finally {
      if (!transport.sessionId) await server.close();
    }
  }

  return {
    async fetch(request: Request, parsedBody?: unknown) {
      const id = request.headers.get('mcp-session-id');
      if (!id) return start(request, parsedBody);
      const session = sessions.get(id);
      if (!session) return new Response(null, { status: 404 });
      session.lastRequest = Date.now();
      const response = await session.transport.handleRequest(request, { parsedBody });
      if (request.method === 'GET' && response.ok && !request.signal.aborted) {
        session.streaming = true;
        request.signal.addEventListener('abort', () => {
          session.streaming = false;
          session.lastRequest = Date.now();
        }, { once: true });
      }
      return response;
    },
    resourceUpdated(uri: string) {
      for (const { server, uris } of sessions.values()) {
        if (uris.has(uri)) void server.server.sendResourceUpdated({ uri }).catch(onerror);
      }
    },
    async close() {
      clearInterval(sweep);
      await Promise.all([...sessions.values()].map(s => s.server.close()));
      sessions.clear();
    },
  };
}
