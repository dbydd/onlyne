import {
  BOARD_REQUEST_BYTES, MemoryStorage, OnlyneError, OnlyneNode, type BoardService, type KeyHook,
  type MaintenanceClock, type Plugins, type Storage, type Transport,
} from '@onlyne/lib';
import { FileStorage } from '@onlyne/node-host/file-storage';
import { SqliteStorage } from '@onlyne/node-host/store';
import { directGateway, GATEWAY_PATH, type LogSink } from '@onlyne/node-host';
import { randomBytes } from 'node:crypto';
import { boardLinks, DEFAULT_NODE_ID, isMountOperation, type McpServerConfig } from './config.ts';
import { mountAction } from './mounts.ts';
import { openDirectory } from './directory.ts';

export function nodeClock(): MaintenanceClock {
  return {
    setTimer: (ms, run) => setTimeout(run, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

export function localUrl({ bind, port }: McpServerConfig['server']): string {
  return 'http://' + (bind === '::1' ? '[::1]' : bind) + ':' + port;
}

export interface OnlyneHost {
  readonly node: OnlyneNode;
  readonly board: BoardService;
  readonly config: McpServerConfig & { node: { id: string } };
  readonly storage: Storage;
  readonly directory: Awaited<ReturnType<typeof openDirectory>>;
  readonly network?: ReturnType<ReturnType<typeof directGateway>['bind']>;
  stop(): Promise<void>;
}

export interface OnlyneHostOptions {
  storage?: 'memory' | 'disk';
  transport?: Transport;
  keys?: KeyHook;
  gatewayToken?: string;
  log?: LogSink;
}

async function gatewayId(storage: Storage): Promise<string> {
  return storage.transaction(async tx => {
    const saved = await tx.get<string>('board/node');
    if (saved) return saved;
    // Retain the implicit owner of pre-existing journals and peer links.
    const existing = await tx.get('board/head') !== undefined || await tx.get('board/directory') !== undefined;
    const id = existing ? DEFAULT_NODE_ID : 'urn:onlyne:gateway:' + randomBytes(6).toString('hex');
    await tx.put('board/node', id);
    return id;
  });
}

/** A gateway owns the store and the network identity. All of its MCP bindings share this instance. */
export async function createOnlyneHost(config: McpServerConfig, options: OnlyneHostOptions = {}): Promise<OnlyneHost> {
  if (config.resources?.some(m => !m.operations.every(isMountOperation))) {
    throw new OnlyneError('invalid_request', 'Mounted services must use dedicated operations.');
  }
  const links = boardLinks(config);
  if (links && (options.keys || options.transport)) throw new OnlyneError('invalid_request', 'Direct links own their transport.');
  const storage = options.storage === 'memory' ? new MemoryStorage() : config.storage_format === 'json'
    ? new FileStorage(config.storage_path) : new SqliteStorage(config.storage_path);
  try {
    const id = config.node.id ?? (options.keys ? DEFAULT_NODE_ID : await gatewayId(storage));
    return await bindHost({ ...config, node: { id } }, options, storage, links);
  } catch (error) {
    if (storage instanceof SqliteStorage) storage.close();
    throw error;
  }
}

async function bindHost(config: OnlyneHost['config'], options: OnlyneHostOptions, storage: Storage,
  links: ReturnType<typeof boardLinks>): Promise<OnlyneHost> {
  const direct = options.keys || options.transport ? undefined : directGateway(config, links ?? {}, options.gatewayToken);
  if (direct && config.server.public_url && !options.gatewayToken) throw new OnlyneError('invalid_request', 'Public links require ONLYNE_GATEWAY_TOKEN.');
  const owner = config.node.id;
  const base_url = config.server.public_url ?? localUrl(config.server) + (direct ? GATEWAY_PATH : '/onlyne/v3');
  let node: OnlyneNode;
  const plugins: Plugins = {
    storage,
    // No private protocol access on a standalone board. Fixed links install their own binding below.
    authenticate: async () => null,
    maintenanceClock: nodeClock(),
    resolve: async id => {
      if (id === owner) return { node_id: id, base_url };
      return node.discovery.resolve(id).catch(async error => {
        if (!(error instanceof OnlyneError) || !['not_found', 'unavailable'].includes(error.error.code)) throw error;
        const entry = await node.trust.entry(id);
        if (!entry || entry.state !== 'trusted' || !entry.base_url) throw error;
        return { node_id: id, base_url: entry.base_url };
      });
    },
    domainCandidates: domain_id => node.discovery.candidates(domain_id),
    allow_loopback: true,
    keys: options.keys, trust_seeds: config.trust_seeds, transport: options.transport,
    ...direct?.plugins,
    decide: async input => mountAction(config.resources ?? [], input),
    inboundThread: async actor => config.board.sources?.some(s => s.node === actor) ?? false,
    handoverProbe: async (probe, sender) => probe.resource.owner === sender && (
      config.board.sources?.some(s => s.node === sender)
      || config.resources?.some(m => m.owner === sender && m.id === probe.resource.id)
    ) ? { answer: 'accept', cursor: probe.cursor } : { answer: 'reject', reason: 'unconfigured_source' },
    runtime: {
      notify: event => {
        if (event.event === 'trust') options.log?.('onlyne.trust', {
          node: event.entry.node_id, phase: event.phase, fingerprint: event.entry.fingerprint,
        });
      },
      supports: async plan => plan.response !== 'await',
      inject: async entry => {
        const accepted = await node.board!.ingest(entry);
        if (!accepted) options.log?.('onlyne.board.ignored', { sender: entry.authenticated_author });
        return { context: owner, consumed: true, outcome: accepted ? 'delivered' : 'skipped' };
      },
    },
  };
  node = new OnlyneNode({
    node_id: owner, base_url, board: config.board, plugins,
    ...(direct ? { request_bytes: BOARD_REQUEST_BYTES } : {}),
    authentication: direct?.authentication ?? (options.keys ? ['signature'] : []),
    now: () => Date.now(), id: () => crypto.randomUUID(),
  });
  const directory = await openDirectory(config, node.board!, storage, direct);
  const network = direct?.bind(node);
  node.client.runMaintenance();
  return {
    node, board: node.board!, config, storage, directory, network,
    async stop() {
      node.client.stopMaintenance();
      await directory.close();
      await network?.close();
      await node.board!.close();
      if (storage instanceof SqliteStorage) storage.close();
    },
  };
}
