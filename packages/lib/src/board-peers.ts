import { fail, OnlyneError, same } from './core.ts';
import { BOARD_ALIAS, BOARD_ID, BOARD_KINDS, BOARD_TEXT_LIMIT } from './board-input.ts';
import { shape } from './validation.ts';
import { boardImages } from './board-images.ts';
import { BoardStore, offsetKey, postKey, topicKey, type StoredTopic } from './board-store.ts';
import type { BoardChange, BoardInput, BoardPost, BoardReceipt, BoardSignal } from './board-types.ts';
import type { Transaction, Transport } from './types.ts';

/** Direct, one-hop federation. A replica never forwards a peer's write or journal. */
export class BoardPeers {
  /** A direct host may learn public role names from a configured origin. */
  onDirectory?: (peer: string, directory: unknown) => Promise<void>;
  readonly #pulls = new Map<string, Promise<void>>();
  readonly #again = new Set<string>();
  readonly #stop = new AbortController();
  readonly #hints = new Map<string, Promise<void>>();
  readonly #dirty = new Set<string>();
  readonly #peers: Set<string>;
  readonly #roster: ReadonlyMap<string, string>;
  readonly #db: BoardStore;
  readonly #transport: Transport;
  readonly #publish: (signal: BoardSignal) => void;

  constructor(db: BoardStore, transport: Transport, peers: string[], roster: ReadonlyMap<string, string>, publish: (signal: BoardSignal) => void) {
    this.#db = db;
    this.#transport = transport;
    this.#peers = new Set(peers);
    this.#roster = roster;
    this.#publish = publish;
  }

  authorize(peer: string): void {
    if (!this.#peers.has(peer)) fail('forbidden', 'This peer is not a board participant.');
  }

  setActive(peer: string, active: boolean): void {
    if (active) this.#peers.add(peer);
    else this.#peers.delete(peer);
  }

  async forward(home: string, agent: string, input: BoardInput): Promise<BoardReceipt> {
    this.authorize(home);
    let receipt: BoardReceipt;
    try {
      receipt = await this.#transport.request<BoardReceipt>(home, 'POST', '/board/msg', { agent, input }, this.#signal(20_000));
    } catch (error) {
      if (error instanceof OnlyneError && !error.error.retryable) throw error;
      fail('unavailable', 'The write is unconfirmed. Read the topic before retrying.', { key: input.meta!.key! });
    }
    // Always catch up through the journal. Applying a write reply directly can skip a concurrent commit.
    try { await this.pull(home); }
    catch { fail('unavailable', 'The writer accepted the change. The local copy is catching up.', { key: input.meta!.key!, accepted: true }); }
    return receipt;
  }

  #signal(timeout: number): AbortSignal {
    return AbortSignal.any([this.#stop.signal, AbortSignal.timeout(timeout)]);
  }

  /** Hints carry no post data. A missed hint is repaired by the host's next sync. */
  changed(): void {
    if (this.#stop.signal.aborted) return;
    for (const peer of this.#peers) {
      if (this.#hints.has(peer)) { this.#dirty.add(peer); continue; }
      this.#hints.set(peer, this.#hint(peer));
    }
  }

  async #hint(peer: string): Promise<void> {
    try {
      do {
        this.#dirty.delete(peer);
        await this.#transport.request(peer, 'POST', '/board/changed', {}, this.#signal(4_000));
      } while (this.#dirty.has(peer) && !this.#stop.signal.aborted);
    } catch { /* The next periodic pull recovers a missed hint. */ }
    finally { this.#hints.delete(peer); this.#dirty.delete(peer); }
  }

  async sync(): Promise<void> {
    const results = await Promise.allSettled([...this.#peers].map(peer => this.pull(peer)));
    const first = results.find(result => result.status === 'rejected');
    if (first?.status === 'rejected') throw first.reason;
  }

  pull(peer: string): Promise<void> {
    this.authorize(peer);
    const active = this.#pulls.get(peer);
    if (active) {
      this.#again.add(peer);
      return active;
    }
    const work = this.#pull(peer);
    this.#pulls.set(peer, work);
    return work;
  }

  async #pull(peer: string): Promise<void> {
    try {
      let after = await this.#db.storage.transaction(async tx => await tx.get<number>(offsetKey(peer)) ?? 0);
      do {
        this.#again.delete(peer);
        const page = await this.#transport.request<{ changes: BoardChange[]; more: boolean; directory?: unknown }>(
          peer, 'GET', '/board/changes?after=' + after + '&images=1', undefined, this.#signal(8_000));
        if (!Array.isArray(page.changes) || page.changes.length > 24 || typeof page.more !== 'boolean' || (page.more && !page.changes.length)) {
          fail('invalid_request', 'Malformed board journal page.');
        }
        this.authorize(peer);
        if (page.directory !== undefined && this.onDirectory) await this.onDirectory(peer, page.directory);
        if (page.changes.length) {
          this.authorize(peer);
          const signals = await this.#db.storage.transaction(async tx => {
            if ((await tx.get<number>(offsetKey(peer)) ?? 0) !== after) fail('conflict', 'The board cursor has moved.');
            const committed: BoardSignal[] = [];
            for (const change of page.changes) {
              await this.#validate(tx, peer, change);
              committed.push(await this.#db.save(tx, peer, change));
            }
            await tx.put(offsetKey(peer), after + page.changes.length);
            return committed;
          });
          after += page.changes.length;
          for (const signal of signals) this.#publish(signal);
        }
        if (page.more) this.#again.add(peer);
      } while (this.#again.has(peer) && !this.#stop.signal.aborted);
    } finally {
      this.#pulls.delete(peer);
      this.#again.delete(peer);
    }
  }

  async #validate(tx: Transaction, peer: string, change: BoardChange): Promise<void> {
    shape(change, 'change', ['topic', 'post', 'images']);
    const { topic, post } = change;
    shape(topic, 'topic', ['id', 'title', 'author', 'state', 'claimant', 'source', 'posts', 'revision', 'updated_at', 'alert_count', 'last_alert_at']);
    shape(post, 'post', ['number', 'author', 'kind', 'msg', 'at', 'reply_to', 'mentions', 'quiet', 'external', 'delivery']);
    if (change.images !== undefined) {
      if (post.kind !== 'post' && post.kind !== 'external') fail('invalid_request', 'Invalid image post.');
      change.images = boardImages(change.images);
    }
    const validTime = (at: string) => typeof at === 'string' && Number.isFinite(Date.parse(at));
    if (typeof topic.id !== 'string' || !BOARD_ID.test(topic.id) || !validTime(topic.updated_at) || !validTime(post.at)
      || typeof topic.title !== 'string' || !topic.title || topic.title.length > 160 || /[\r\n]/.test(topic.title)
      || !['open', 'claimed', 'resolved'].includes(topic.state) || !Number.isSafeInteger(topic.alert_count) || topic.alert_count < 0
      || (topic.last_alert_at !== undefined && !validTime(topic.last_alert_at))
      || (topic.state === 'claimed' ? !topic.claimant || !this.#roster.has(topic.claimant) : topic.claimant !== undefined)
      || !Number.isSafeInteger(post.number) || post.number < 1
      || (post.reply_to !== undefined && (!Number.isSafeInteger(post.reply_to) || post.reply_to < 1 || post.reply_to >= post.number))
      || (post.quiet !== undefined && post.quiet !== 'burst_limit')
      || (post.kind === 'send' ? !post.reply_to || post.mentions?.length || !['pending', 'accepted', 'unknown', 'refused', 'unreachable'].includes(post.delivery ?? '') : post.delivery !== undefined)
      || typeof post.msg !== 'string' || post.msg.length > BOARD_TEXT_LIMIT || !Array.isArray(post.mentions)
      || new Set(post.mentions).size !== post.mentions.length || post.mentions.some(name => !this.#roster.has(name) || name === post.author)
      || typeof post.author !== 'string'
      || (post.kind === 'external' ? !post.external || post.author !== '@' + post.external.source
        : !BOARD_KINDS.includes(post.kind) || !this.#roster.has(post.author) || post.external !== undefined)) {
      fail('invalid_request', 'Invalid board journal entry.');
    }
    if (post.external) {
      const ext = post.external;
      shape(ext, 'external', ['source', 'from', 'platform', 'can_reply', 'truncated', 'attachments']);
      if (typeof ext.source !== 'string' || !BOARD_ALIAS.test(ext.source) || topic.source !== ext.source
        || typeof ext.can_reply !== 'boolean' || (ext.truncated !== undefined && ext.truncated !== true)
        || (ext.attachments !== undefined && (!Number.isSafeInteger(ext.attachments) || ext.attachments < 1))
        || (ext.from !== undefined && (typeof ext.from !== 'string' || ext.from.length > 200))
        || (ext.platform !== undefined && (typeof ext.platform !== 'string' || ext.platform.length > 64))) {
        fail('invalid_request', 'Invalid external post.');
      }
    }
    const current = await tx.get<StoredTopic>(topicKey(topic.id));
    if (current && current.home !== peer) fail('id_conflict', 'A different gateway owns this topic.');
    if (current ? topic.author !== current.topic.author || topic.title !== current.topic.title || topic.source !== current.topic.source
      : topic.author !== post.author || topic.state !== 'open' || (post.kind !== 'external' && (post.kind !== 'post'
        || topic.source !== undefined || this.#roster.get(post.author) !== peer))) fail('invalid_request', 'Invalid topic origin.');
    if (topic.revision !== (current?.topic.revision ?? 0) + 1) fail('revision_conflict', 'Topic journal has a gap.');
    const previous = current?.topic.posts ?? 0;
    if (topic.posts === previous + 1 && post.number === topic.posts && (!post.delivery || post.delivery === 'pending')) return;
    // Only a pending external reply may change in place, and only its delivery field changes.
    const prior = await tx.get<BoardPost>(postKey(topic.id, post.number));
    if (!current || topic.posts !== previous || !prior || prior.kind !== 'send' || !['pending', 'unknown'].includes(prior.delivery ?? '')
      || !same({ ...current.topic, revision: topic.revision, updated_at: topic.updated_at }, topic)
      || post.delivery === prior.delivery || post.delivery === 'pending'
      || !same({ ...post, delivery: prior.delivery }, prior)) fail('revision_conflict', 'A committed post is immutable.');
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await Promise.allSettled([...this.#pulls.values(), ...this.#hints.values()]);
  }
}
