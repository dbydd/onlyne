import { StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { bearer } from '@onlyne/node-host';

/** A framing bridge only. The single gateway owns all state, event streams and agent identity. */
export async function connectStdio(url: URL, token?: string, role?: string) {
  const authorization = bearer(token);
  const http = new StreamableHTTPClientTransport(url, { requestInit: {
    redirect: 'error', headers: { ...(authorization ? { Authorization: authorization } : {}), ...(role ? { 'Onlyne-Role': encodeURIComponent(role) } : {}) },
  } });
  const stdio = new StdioServerTransport();
  const pending = new Map<string | number, AbortController>();
  const report = (error: Error) => console.error(error.message);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const controller of pending.values()) controller.abort();
    pending.clear();
    if (http.sessionId) await http.terminateSession().catch(report);
    await Promise.allSettled([http.close(), stdio.close()]);
  }
  stdio.onclose = () => { void close(); };
  stdio.onerror = http.onerror = report;
  http.onmessage = message => {
    if ('id' in message && message.id != null && !('method' in message)) pending.delete(message.id);
    void stdio.send(message).catch(report);
  };
  stdio.onmessage = message => {
    if (!('method' in message)) return;
    if (message.method === 'notifications/cancelled') {
      const id = message.params?.requestId;
      if (typeof id === 'string' || typeof id === 'number') {
        pending.get(id)?.abort();
        pending.delete(id);
      }
      return;
    }
    if (!('id' in message)) { void http.send(message).catch(report); return; }
    const id = message.id;
    const controller = new AbortController();
    pending.set(id, controller);
    const fail = () => {
      if (closed || pending.get(id) !== controller) return;
      pending.delete(id);
      void stdio.send({ jsonrpc: '2.0', id, error: { code: -32603,
        message: 'Board connection lost. Check that the gateway is running, then read the topic before retrying.' } }).catch(report);
    };
    void http.send(message, { requestSignal: controller.signal, onRequestStreamEnd: fail }).catch(fail);
  };
  await http.start();
  await stdio.start();
  return { close };
}
