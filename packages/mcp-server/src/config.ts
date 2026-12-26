import { BOARD_ALIAS, OnlyneError, type TrustSeed } from '@onlyne/lib';
import { parseLinks, type GatewayLinks } from '@onlyne/node-host';
import type { Locale } from '@onlyne/node-host/i18n';
import { dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { t } from './server-text.ts';

export const DEFAULT_NODE_ID = 'urn:onlyne:gateway:board';
const name = z.string().regex(BOARD_ALIAS);
const nodeId = z.string().min(1);
const port = z.number().int().min(0).max(65535);
const endpoint = z.url({ protocol: /^https?$/ }).refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/onlyne/v3'
    && (url.protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname));
}, 'Use a node base URL ending in /onlyne/v3 without credentials, query or fragment.');
const reserved = new Set(['read', 'list_events', 'describe', 'handover', 'send']);
export const isMountOperation = (op: string) => !!op && op === op.trim() && !reserved.has(op);
const mount = z.strictObject({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), owner: nodeId, id: z.string().min(1),
  url: z.string().optional(),
  operations: z.array(z.string().refine(isMountOperation, 'Use a service operation, not a reserved protocol operation.')).default([]),
  log: z.boolean().default(false),
});
export type ResourceMount = z.infer<typeof mount>;
const fileSchema = z.strictObject({
  node: z.strictObject({ id: nodeId.optional() }).prefault({}),
  server: z.strictObject({
    bind: z.enum(['127.0.0.1', 'localhost', '::1']).default('127.0.0.1'),
    port: port.default(3996), public_url: endpoint.refine(url => new URL(url).protocol === 'https:', 'Use HTTPS.').optional(),
  }).prefault({}),
  storage: z.union([z.strictObject({ directory: z.string().min(1) }), z.strictObject({ path: z.string().min(1) })]),
  peers: z.array(endpoint).optional(),
  trust_seeds: z.array(z.strictObject({ node_id: nodeId, fingerprint: z.string().min(1) })).optional(),
  board: z.strictObject({
    agents: z.array(name).default([]),
    aliases: z.record(name, name).optional(),
    peers: z.array(z.strictObject({ node: nodeId, agents: z.array(name).default([]), url: z.string().optional() })).optional(),
    sources: z.array(z.strictObject({
      node: nodeId, name, url: z.string().optional(), notify: z.array(name).optional(), allow_send: z.boolean().optional(),
    })).optional(),
  }).prefault({}),
  resources: z.array(mount).default([]),
  language: z.enum(['en', 'zh-CN']).optional(),
});

export interface McpServerConfig {
  node: { id?: string };
  server: { bind: string; port: number; public_url?: string };
  storage_path: string;
  storage_format?: 'sqlite' | 'json';
  peers?: string[];
  trust_seeds?: TrustSeed[];
  board: z.infer<typeof fileSchema>['board'];
  resources?: ResourceMount[];
  language?: Locale;
}

/** An address next to a peer, source or mount selects fixed links for this gateway. */
export function boardLinks(config: McpServerConfig): GatewayLinks | undefined {
  const entries = [...config.board.peers ?? [], ...config.board.sources ?? [],
    ...(config.resources ?? []).map(({ owner, url }) => ({ node: owner, url }))];
  if (!entries.some(entry => entry.url !== undefined)) return;
  if (config.peers?.length || config.trust_seeds?.length) {
    throw new OnlyneError('invalid_request', 'Direct links cannot be mixed with signed discovery or trust seeds.');
  }
  const links: GatewayLinks = Object.create(null);
  for (const { node, url } of entries) {
    if (url === undefined) continue;
    if (links[node] !== undefined && links[node] !== url) throw new OnlyneError('invalid_request', 'Conflicting gateway addresses.');
    links[node] = url;
  }
  if (entries.some(({ node }) => !links[node])) throw new OnlyneError('invalid_request', 'Provide a URL for every linked gateway.');
  return parseLinks(links);
}

/** Paths in new configs are relative to the config. The original JSON store keeps its cwd semantics. */
export async function loadConfig(path?: string, env: Record<string, string | undefined> = process.env): Promise<McpServerConfig> {
  let raw: unknown = { storage: { directory: resolve(homedir(), '.local/share/onlyne') } };
  if (path !== undefined) {
    try { raw = await Bun.file(path).json(); }
    catch { throw new OnlyneError('invalid_request', t('config.unreadable', { path })); }
  }
  const result = fileSchema.safeParse(raw);
  if (!result.success) throw new OnlyneError('invalid_request', z.prettifyError(result.error));
  const { storage, server, node, ...rest } = result.data;
  if (env.ONLYNE_PORT !== undefined) server.port = port.parse(Number(env.ONLYNE_PORT));
  if (env.ONLYNE_BIND !== undefined) server.bind = fileSchema.shape.server.unwrap().shape.bind.parse(env.ONLYNE_BIND);
  if (env.ONLYNE_NODE_ID !== undefined) node.id = nodeId.parse(env.ONLYNE_NODE_ID);
  if (new Set(rest.resources.map(m => m.name)).size !== rest.resources.length) {
    throw new OnlyneError('invalid_request', 'Duplicate resource name.');
  }
  const config: McpServerConfig = {
    ...rest, server, node,
    ...('directory' in storage
      ? { storage_path: resolve(dirname(path ?? '.'), storage.directory, '.onlyne-board', 'board.sqlite'), storage_format: 'sqlite' as const }
      : { storage_path: resolve(storage.path), storage_format: 'json' as const }),
  };
  boardLinks(config);
  return config;
}
