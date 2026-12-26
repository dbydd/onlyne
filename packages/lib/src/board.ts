import { fail, key, requireValue, same, type Context } from './core.ts';
import type { OnlyneClient } from './client.ts';
import type { Entry, Transaction, Transport } from './types.ts';
import { acknowledgement, BOARD_ALIAS, boardInput, boardRoster, excerpt, mentions } from './board-input.ts';
import { BoardStore, postKey, topicKey, type StoredTopic } from './board-store.ts';
import { BoardExternal } from './board-external.ts';
import { BoardPeers } from './board-peers.ts';
import type { BoardInput, BoardOptions, BoardPost, BoardReceipt, BoardSignal, BoardTopic } from './board-types.ts';

interface Remembered { input: BoardInput; receipt: BoardReceipt }
interface WriteResult {
  receipt: BoardReceipt;
  signal?: BoardSignal;
  dispatch?: Awaited<ReturnType<BoardExternal['reserve']>>;
}
const BURST_MS = 5 * 60_000;
const MAX_ALERTS = 8;

/** Embedded in a gateway. Agent identity comes from its authenticated host binding. */
export class BoardService {
  readonly #ctx: Context;
  readonly #roster: Map<string, string>;
  readonly #aliases = new Map<string, string>();
  readonly #listeners = new Set<(event: BoardSignal) => void>();
  readonly #external: BoardExternal;
  readonly read: BoardStore;
  readonly peers: BoardPeers;

  constructor(ctx: Context, client: OnlyneClient, transport: Transport, options: BoardOptions) {
    this.#ctx = ctx;
    this.#roster = boardRoster(ctx.node, options);
    this.read = new BoardStore(ctx.storage, ctx.node, this.agents(true));
    this.peers = new BoardPeers(this.read, transport, (options.peers ?? []).map(p => p.node), this.#roster, event => this.#publish(event));
    this.#external = new BoardExternal(ctx, this.read, client, structuredClone(options.sources ?? []), event => this.#committed(event));
  }

  agents(local = false): string[] {
    return [...this.#roster].filter(([, node]) => !local || node === this.#ctx.node).map(([name]) => name).sort();
  }

  /** Host-managed names. A nickname always points directly at a member, never another nickname. */
  role(name: string): string { return this.#aliases.get(name) ?? name; }
  aliases(): Record<string, string> { return Object.fromEntries(this.#aliases); }

  /** Prepare one atomic directory swap. A role may never silently change its home gateway. */
  prepareRoster(options: BoardOptions, aliases: Record<string, string>): () => void {
    const roster = boardRoster(this.#ctx.node, options);
    for (const [name, owner] of this.#roster) {
      if (roster.get(name) !== owner) fail('conflict', 'Retain the roles that own earlier posts.');
    }
    const names = new Map(Object.entries(aliases));
    for (const [name, role] of names) {
      if (!BOARD_ALIAS.test(name) || name === 'all' || roster.has(name) || !roster.has(role)) {
        fail('invalid_request', 'Use an unused alias and an existing role.');
      }
    }
    return () => {
      for (const [name, owner] of roster) {
        this.#roster.set(name, owner);
        if (owner === this.#ctx.node) this.read.addReader(name);
      }
      this.#aliases.clear();
      for (const [name, role] of names) this.#aliases.set(name, role);
    };
  }

  localDirectory() {
    const roles = this.agents(true);
    return { roles, aliases: Object.fromEntries([...this.#aliases].filter(([, role]) => roles.includes(role))) };
  }

  onChange(listener: (event: BoardSignal) => void): () => void {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  #publish(signal: BoardSignal): void {
    for (const listener of this.#listeners) {
      try { listener(structuredClone(signal)); } catch { /* A disconnected viewer cannot undo a commit. */ }
    }
  }

  #committed(signal: BoardSignal): void {
    this.#publish(signal);
    this.peers.changed();
  }

  ingest(entry: Entry): Promise<boolean> { return this.#external.ingest(entry); }
  async maintain(): Promise<void> { await Promise.all([this.#external.recover(), this.peers.sync()]); }
  async close(): Promise<void> {
    this.#listeners.clear();
    await Promise.all([this.peers.close(), this.#external.close()]);
  }

  async msg(agent: string, value: unknown): Promise<BoardReceipt> {
    agent = this.role(agent);
    if (this.#roster.get(agent) !== this.#ctx.node) fail('forbidden', 'No such local agent.');
    const input = boardInput(value);
    const meta = input.meta!;
    // Resolve nicknames at the originating gateway, before routing to a topic owner.
    if (input.delivery_kind !== 'send' && (meta.mentions !== undefined || this.#aliases.size && input.msg.includes('@'))) {
      meta.mentions = mentions(input, agent, this.#roster, this.#aliases);
    }
    meta.key ??= this.#ctx.id();
    if (meta.topic !== undefined) {
      const { home } = await this.#ctx.storage.transaction(async tx => requireValue(await tx.get<StoredTopic>(topicKey(meta.topic!))));
      if (home !== this.#ctx.node) return this.peers.forward(home, agent, input);
    }
    return this.#write(agent, input);
  }

  /** A peer can only speak for its own aliases, on topics this gateway already owns. */
  async fromPeer(peer: string, agent: string, value: unknown): Promise<BoardReceipt> {
    this.peers.authorize(peer);
    if (!this.#roster.has(agent) && this.peers.onDirectory) await this.peers.pull(peer);
    this.peers.authorize(peer);
    if (this.#roster.get(agent) !== peer) fail('forbidden', 'Agent is not hosted by this peer.');
    const input = boardInput(value);
    if (!input.meta?.topic || !input.meta.key) fail('invalid_request', 'A routed write requires a topic and retry key.');
    return this.#write(agent, input);
  }

  async #write(agent: string, input: BoardInput): Promise<BoardReceipt> {
    const slot = key('board', 'request', agent, input.meta!.key!);
    const result = await this.#ctx.storage.transaction<WriteResult>(async tx => {
      const saved = await tx.get<Remembered>(slot);
      if (saved) {
        if (!same(saved.input, input)) fail('id_conflict', 'This retry key was already used for different content.');
        return { receipt: saved.receipt };
      }
      const committed = await this.#append(tx, agent, input);
      await tx.put(slot, { input, receipt: committed.receipt } satisfies Remembered);
      return committed;
    });
    if (result.signal) this.#committed(result.signal);
    // A transport interruption does not roll back an already committed post. Maintenance resumes the job.
    if (result.dispatch) await this.#external.deliver(result.dispatch).catch(() => {});
    if (result.receipt.delivery) {
      const { topic, number } = result.receipt;
      const post = await this.read.post(topic, number);
      return { ...result.receipt, delivery: post.delivery };
    }
    return result.receipt;
  }

  async #append(tx: Transaction, agent: string, input: BoardInput): Promise<WriteResult> {
    const { msg, delivery_kind: kind } = input;
    const meta = input.meta!;
    const now = this.#ctx.now();
    const at = new Date(now).toISOString();
    const id = meta.topic ?? this.#ctx.id();
    const stored = await tx.get<StoredTopic>(topicKey(id));
    if (meta.topic && !stored) fail('not_found', 'Topic not found.');
    if (!meta.topic && stored) fail('id_conflict', 'Topic id already in use.');
    if (stored && stored.home !== this.#ctx.node) fail('forbidden', 'This gateway cannot commit to a replica.');
    const topic: BoardTopic = stored?.topic ?? {
      id, title: meta.title ?? excerpt(msg.trim().split(/[\r\n]/)[0] || meta.images?.[0]?.alt?.trim() || '[图片]', 100), author: agent, state: 'open',
      posts: 0, revision: 0, updated_at: at, alert_count: 0,
    };
    if (meta.reply_to && meta.reply_to > topic.posts) fail('not_found', 'No such post in this topic.');
    const targets = mentions(input, agent, this.#roster);
    const fold = (folded: BoardReceipt['folded'], number = topic.posts): WriteResult => ({
      receipt: { topic: id, number, revision: topic.revision, folded },
    });
    if (kind === 'post' && stored && !meta.images) {
      if (acknowledgement(msg)) return fold('acknowledgement');
      const last = requireValue(await tx.get<BoardPost>(postKey(id, topic.posts)));
      if (last.kind === 'post' && !last.images && last.msg === msg && last.reply_to === meta.reply_to && same(last.mentions, targets)
        && now - Date.parse(last.at) < BURST_MS) return fold('duplicate');
    }
    if (kind === 'claim' && topic.claimant === agent) return fold('unchanged');
    if (kind === 'reopen') {
      if (topic.state !== 'resolved') fail('conflict', 'This topic is already active.');
      topic.state = 'open';
    } else {
      if (topic.state === 'resolved') fail('thread_closed', 'Reopen the topic to continue.');
      if (kind !== 'post' && topic.claimant && topic.claimant !== agent) fail('conflict', 'This topic is already claimed by ' + topic.claimant + '.');
      if (kind === 'claim') {
        topic.state = 'claimed';
        topic.claimant = agent;
      } else if (kind === 'release' || kind === 'resolve') {
        if (kind === 'release' && !topic.claimant) fail('conflict', 'This topic has no claimant.');
        topic.state = kind === 'resolve' ? 'resolved' : 'open';
        delete topic.claimant;
      }
    }
    const post: BoardPost = {
      number: ++topic.posts, author: agent, at, kind, msg, mentions: targets,
      ...(meta.reply_to ? { reply_to: meta.reply_to } : {}), ...(kind === 'send' ? { delivery: 'pending' } : {}),
    };
    if (targets.length) {
      if (!topic.last_alert_at || now - Date.parse(topic.last_alert_at) >= BURST_MS) topic.alert_count = 0;
      if (topic.alert_count >= MAX_ALERTS) post.quiet = 'burst_limit';
      else { topic.alert_count++; topic.last_alert_at = at; }
    }
    topic.revision++;
    topic.updated_at = at;
    const dispatch = kind === 'send' ? await this.#external.reserve(tx, id, post) : undefined;
    const signal = await this.read.save(tx, this.#ctx.node, { topic, post, images: meta.images });
    const receipt: BoardReceipt = { topic: id, number: post.number, revision: topic.revision,
      ...(post.delivery ? { delivery: post.delivery } : {}), ...(post.quiet ? { quiet: post.quiet } : {}) };
    return { receipt, signal, dispatch };
  }
}
