import { createMcpHandler, McpServer, ResourceNotFoundError } from '@modelcontextprotocol/server';
import { BOARD_ALIAS, OnlyneError } from '@onlyne/lib';
import { z } from 'zod';
import type { OnlyneHost } from './node.ts';

export const USER_ROOT = 'onlyne://user';
const name = z.string().regex(BOARD_ALIAS).refine(value => value !== 'all');
const action = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('link'), node: z.string().min(1), url: z.string().min(1), agents: z.array(name).max(20).default([]) }),
  z.strictObject({ action: z.enum(['pause', 'resume']), node: z.string().min(1) }),
  z.strictObject({ action: z.literal('sync') }),
  z.strictObject({ action: z.literal('role'), role: name, alias: name.optional() }),
  z.strictObject({ action: z.literal('unalias'), alias: name }),
]);
interface ManagementOptions {
  endpoints: { chat: string; user: string; gateway: string };
  auth: { chat: boolean; user: boolean; gateway: boolean };
}

/** Operator-only surface. Process lifecycle stays with the process owner or the Tern supervisor. */
export function createManagement(host: OnlyneHost, options: ManagementOptions) {
  const { board, directory, config } = host;
  const status = () => ({ node: config.node.id, roles: board.agents(true), aliases: board.aliases(), peers: directory.peers(),
    sources: (config.board.sources ?? []).map(source => source.name), auth: options.auth, endpoints: options.endpoints,
    mode: host.network ? 'direct' : 'signature' });
  const handler = createMcpHandler(() => {
    const server = new McpServer({ name: 'onlyne-user', version: '3.2.0' });
    server.server.registerCapabilities({ resources: { subscribe: true } });
    server.server.setRequestHandler('resources/list', async () => ({ resources: [
      { uri: USER_ROOT, name: 'Gateway settings', mimeType: 'application/json' },
    ] }));
    server.server.setRequestHandler('resources/read', async ({ params: { uri } }) => {
      if (uri !== USER_ROOT) throw new ResourceNotFoundError(uri);
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(status()) }] };
    });
    server.registerTool('manage', { description: 'Manage local names, live peer links and synchronization.',
      inputSchema: z.strictObject({ action: z.enum(['link', 'pause', 'resume', 'sync', 'role', 'unalias']),
        node: z.string().optional(), url: z.string().optional(), agents: z.array(name).optional(), role: name.optional(), alias: name.optional() }) },
    async args => {
      try {
        const parsed = action.safeParse(args);
        if (!parsed.success) throw new OnlyneError('invalid_request', 'Check action and its fields.');
        const input = parsed.data;
        switch (input.action) {
          case 'link': {
            const { node, url, agents } = input;
            await directory.link({ node, url, agents });
            break;
          }
          case 'pause': case 'resume': {
            const peer = directory.peers().find(p => p.node === input.node);
            if (!peer?.url) throw new OnlyneError('not_found', 'No direct link for this gateway.');
            await directory.link({ ...peer, url: peer.url, paused: input.action === 'pause' });
            break;
          }
          case 'sync': await board.maintain(); break;
          case 'role': await directory.use(input.role, input.alias); break;
          case 'unalias': await directory.removeAlias(input.alias); break;
        }
        const result = status();
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      } catch (error) {
        const result = error instanceof OnlyneError ? error.error : { code: 'unavailable', message: 'Cannot complete the management operation.' };
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }] };
      }
    });
    return server;
  });
  return handler;
}
