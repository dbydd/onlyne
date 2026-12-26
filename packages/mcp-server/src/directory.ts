import { BOARD_ALIAS, OnlyneError, type BoardService, type Storage } from '@onlyne/lib';
import type { directGateway } from '@onlyne/node-host';
import { z } from 'zod';
import type { McpServerConfig } from './config.ts';

export interface Peer { node: string; agents: string[]; url: string; paused?: boolean }
const name = z.string().regex(BOARD_ALIAS).refine(value => value !== 'all');
const roster = z.strictObject({ roles: z.array(name).max(20), aliases: z.record(name, name) });
type Roster = z.infer<typeof roster>;
type Directory = Roster & { peers: Peer[]; learned?: Record<string, Roster> };
const slot = 'board/directory';

/** An operator selects the nodes. Each node advertises only its own names with its journal. */
export async function openDirectory(config: McpServerConfig, board: BoardService, storage: Storage,
  direct?: ReturnType<typeof directGateway>) {
  let state: Directory = await storage.transaction(tx => tx.get<Directory>(slot)) ?? { roles: [], aliases: {}, peers: [] };
  const listeners = new Set<() => void>();
  const services = new Set([...config.board.sources?.map(s => s.node) ?? [], ...config.resources?.map(m => m.owner) ?? []]);
  function peers(snapshot = state) {
    const entries = [...config.board.peers ?? [], ...direct ? snapshot.peers : []];
    return [...new Map(entries.map(p => [p.node, p])).values()].map(peer => {
      const learned = direct ? snapshot.learned?.[peer.node]?.roles : undefined;
      return { ...peer, agents: [...new Set([...peer.agents, ...learned ?? []])] };
    });
  }
  function prepare(snapshot: Directory) {
    const all = peers(snapshot);
    const agents = [...new Set([...config.board.agents, ...snapshot.roles])];
    const aliases = new Map(Object.entries({ ...config.board.aliases, ...snapshot.aliases }));
    if (direct) for (const peer of all) {
      if (!peer.url || services.has(peer.node)) throw new OnlyneError('invalid_request', 'Use a separate board gateway with its own URL.');
      direct.endpoint(peer.node, peer.url);
      for (const [alias, target] of Object.entries(snapshot.learned?.[peer.node]?.aliases ?? {})) {
        if (!peer.agents.includes(target) || aliases.has(alias) && aliases.get(alias) !== target) {
          throw new OnlyneError('conflict', 'These gateways advertise conflicting aliases.');
        }
        aliases.set(alias, target);
      }
    }
    const apply = board.prepareRoster({ agents, peers: all, sources: config.board.sources }, Object.fromEntries(aliases));
    return () => {
      apply();
      if (direct) for (const peer of snapshot.peers) {
        board.peers.setActive(peer.node, !peer.paused);
        if (peer.paused) direct.unlink(peer.node);
        else direct.link(peer.node, peer.url);
      }
    };
  }
  prepare(state)();
  let tail = Promise.resolve();
  function change(fn: (next: Directory) => void, advertise = false) {
    const pending = tail.then(async () => {
      const next = structuredClone(state);
      fn(next);
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      const apply = prepare(next);
      await storage.transaction(tx => tx.put(slot, next));
      state = next;
      apply();
      for (const listener of listeners) listener();
      if (advertise) board.peers.changed();
    });
    tail = pending.catch(() => {});
    return pending;
  }
  if (direct) board.peers.onDirectory = async (peer, raw) => {
    const data = roster.safeParse(raw);
    if (!data.success) throw new OnlyneError('invalid_request', 'Invalid gateway role list.');
    await change(next => {
      board.peers.authorize(peer);
      const roles = [...new Set([...next.learned?.[peer]?.roles ?? [], ...data.data.roles])];
      next.learned = { ...next.learned, [peer]: { roles, aliases: data.data.aliases } };
    });
  };
  function local(input: string) {
    const role = board.role(input);
    if (board.agents().includes(role) && !board.agents(true).includes(role)) {
      throw new OnlyneError('forbidden', 'This role belongs to another gateway.');
    }
    return role;
  }
  return {
    peers: () => peers(), local,
    onChange(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    async use(input: string, nickname?: string) {
      if (!name.safeParse(input).success || nickname !== undefined && !name.safeParse(nickname).success) {
        throw new OnlyneError('invalid_request', 'Choose a role of 1–40 letters, digits, underscores or hyphens.');
      }
      let role = local(input);
      if (board.agents(true).includes(role) && (!nickname || board.role(nickname) === role)) return role;
      await change(next => {
        role = local(input);
        if (!board.agents(true).includes(role)) {
          if (!direct && peers().length) throw new OnlyneError('invalid_request', 'Use a listed local role with legacy peers.');
          next.roles.push(role);
        }
        if (nickname && nickname !== role) {
          if (board.agents().includes(nickname) || (board.role(nickname) !== nickname && board.role(nickname) !== role)) {
            throw new OnlyneError('conflict', 'That name is already taken.');
          }
          next.aliases = { ...next.aliases, [nickname]: role };
        }
      }, true);
      return role;
    },
    async removeAlias(alias: string) {
      await change(next => {
        if (!Object.hasOwn(next.aliases, alias)) throw new OnlyneError('not_found', 'No runtime alias by this name.');
        delete next.aliases[alias];
      }, true);
    },
    async link(peer: Peer) {
      if (!direct) throw new OnlyneError('invalid_request', 'Live links require a direct gateway.');
      await change(next => {
        const previous = peers().find(p => p.node === peer.node);
        const agents = [...new Set([...previous?.agents ?? [], ...peer.agents])];
        next.peers = [...next.peers.filter(p => p.node !== peer.node), { ...peer, agents }];
      });
      if (!peer.paused) {
        void board.peers.pull(peer.node).catch(() => {});
        board.peers.changed();
      }
    },
    async close() { listeners.clear(); await tail; },
  };
}
