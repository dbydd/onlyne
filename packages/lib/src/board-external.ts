import type { OnlyneClient } from './client.ts';
import { fail, key, requireValue, type Context } from './core.ts';
import { outboundKey } from './delivery.ts';
import type { Entry, MessageRef, Outbound, ThreadRef, Transaction } from './types.ts';
import { BOARD_TEXT_LIMIT, excerpt } from './board-input.ts';
import { boardImages } from './board-images.ts';
import type { BoardPost, BoardSignal, BoardSource, BoardTopic } from './board-types.ts';
import { BoardStore, postKey, topicKey, type StoredTopic } from './board-store.ts';

interface ReturnRoute { thread: ThreadRef; original: MessageRef }
interface Dispatch { id: string; topic: string; number: number; route: ReturnRoute }
const routeKey = (topic: string, n: number) => key('board', 'route', topic, String(n));
const answerKey = (topic: string, n: number) => key('board', 'answer', topic, String(n));
const pendingKey = (id: string) => key('board', 'pending', id);

/** Only the receiving gateway sees platform addressing. An agent can name just an inbound post. */
export class BoardExternal {
  readonly #ctx: Context;
  readonly #db: BoardStore;
  readonly #client: OnlyneClient;
  readonly #sources: BoardSource[];
  readonly #publish: (event: BoardSignal) => void;
  readonly #sending = new Map<string, Promise<Outbound['state']>>();
  readonly #stop = new AbortController();

  constructor(ctx: Context, db: BoardStore, client: OnlyneClient, sources: BoardSource[], publish: (event: BoardSignal) => void) {
    this.#ctx = ctx;
    this.#db = db;
    this.#client = client;
    this.#sources = sources;
    this.#publish = publish;
  }

  /** Called only on authenticated runtime injection. No peer or MCP route accepts a raw Entry. */
  async ingest(entry: Entry): Promise<boolean> {
    const { message, thread_ref: thread } = entry;
    const source = this.#sources.find(item => item.node === entry.authenticated_author);
    if (!source || message.sender !== source.node || thread.owner !== source.node) return false;
    const data = message.meta?.data;
    const original: MessageRef = { sender: message.sender, id: message.id };
    const signal = await this.#db.storage.transaction(async tx => {
      const seen = key('board', 'received', source.node, message.id);
      if (await tx.get(seen)) return;
      // Only validated raster bytes cross onto the board. Never publish platform paths or handles.
      let images;
      if (data?.images !== undefined) {
        try { images = boardImages(data.images); } catch { /* Keep the message and attachment count. */ }
      }
      const body = images && message.msg === '[message]' ? '' : message.msg;
      const link = key('board', 'external', thread.owner, thread.id);
      const previous = await tx.get<string>(link);
      const at = new Date(this.#ctx.now()).toISOString();
      const author = '@' + source.name;
      const topic: BoardTopic = previous === undefined ? {
        id: this.#ctx.id(), source: source.name, title: excerpt(source.name + ' · ' + (body.split(/[\r\n]/)[0] || '[图片]'), 160),
        state: 'open', author, posts: 0, revision: 0, updated_at: at, alert_count: 0,
      } : requireValue(await tx.get<StoredTopic>(topicKey(previous))).topic;
      if (previous === undefined && await tx.get(topicKey(topic.id))) fail('id_conflict', 'Topic id already in use.');
      if (topic.state === 'resolved') topic.state = 'open';
      topic.alert_count = 0;
      delete topic.last_alert_at;
      topic.updated_at = at;
      topic.revision++;
      const post: BoardPost = {
        number: ++topic.posts, author, at, kind: 'external', msg: excerpt(body, BOARD_TEXT_LIMIT),
        mentions: [...new Set(source.notify ?? [])],
        external: {
          source: source.name, can_reply: source.allow_send === true,
          ...(message.msg.length > BOARD_TEXT_LIMIT ? { truncated: true } : {}),
          ...(Array.isArray(data?.attachments) && data.attachments.length ? { attachments: data.attachments.length } : {}),
          ...(typeof data?.from === 'string' ? { from: excerpt(data.from, 200) } : {}),
          ...(typeof data?.platform === 'string' ? { platform: excerpt(data.platform, 64) } : {}),
        },
      };
      await tx.put(seen, true);
      await tx.put(link, topic.id);
      if (source.allow_send) await tx.put(routeKey(topic.id, post.number), { thread, original } satisfies ReturnRoute);
      return this.#db.save(tx, this.#ctx.node, { topic, post, images });
    });
    if (signal) this.#publish(signal);
    return true;
  }

  /** Reserve the reply and its stable network id in the same transaction as the board post. */
  async reserve(tx: Transaction, topic: string, post: BoardPost): Promise<Dispatch> {
    const parent = post.reply_to!;
    const route = await tx.get<ReturnRoute>(routeKey(topic, parent));
    if (!route || !this.#allowed(route)) fail('forbidden', 'Reply to an external post with can_reply enabled.');
    const slot = answerKey(topic, parent);
    if (await tx.get(slot)) fail('conflict', 'There is already a reply to this external post. Check its delivery first.');
    const dispatch = { id: this.#ctx.id(), topic, number: post.number, route };
    await tx.put(slot, post.number);
    await tx.put(pendingKey(dispatch.id), dispatch);
    return dispatch;
  }

  #allowed(route: ReturnRoute): boolean {
    return this.#sources.some(item => item.node === route.thread.owner && item.allow_send === true);
  }

  async recover(): Promise<void> {
    const rows = await this.#db.storage.transaction(tx => tx.scan<Dispatch>('board/pending/'));
    const results = await Promise.allSettled(rows.map(({ value }) => this.deliver(value)));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  }

  deliver(job: Dispatch): Promise<Outbound['state']> {
    const active = this.#sending.get(job.id);
    if (active) return active;
    const sending = this.#deliver(job).finally(() => this.#sending.delete(job.id));
    this.#sending.set(job.id, sending);
    return sending;
  }

  async #deliver({ id, topic, number, route }: Dispatch): Promise<Outbound['state']> {
    // Once the network outbox exists, its maintenance loop owns retry timing and idempotency.
    const { post, outbound } = await this.#db.storage.transaction(async tx => ({
      post: requireValue(await tx.get<BoardPost>(postKey(topic, number))),
      outbound: await tx.get<Outbound>(outboundKey(this.#ctx.node, id)),
    }));
    let state = outbound?.state;
    if (!state) {
      if (!this.#allowed(route)) state = 'refused';
      else {
        const result = await this.#client.send(route.thread.owner, {
          id, sender: this.#ctx.node, delivery_kind: 'reply', msg: post.msg,
          meta: { thread: route.thread, in_reply_to: route.original, relation: 'reply' },
        }, { execution: 'existing', response: 'none' }, { signal: this.#stop.signal });
        state = result.admission;
      }
    }
    const delivery = state;
    if (post.delivery === delivery) return delivery;
    const signal = await this.#db.storage.transaction(async tx => {
      if (!await tx.get(pendingKey(id))) return;
      const row = requireValue(await tx.get<StoredTopic>(topicKey(topic)));
      row.topic.revision++;
      row.topic.updated_at = new Date(this.#ctx.now()).toISOString();
      if (delivery === 'refused') await tx.delete(answerKey(topic, post.reply_to!));
      if (delivery !== 'pending' && delivery !== 'unknown') await tx.delete(pendingKey(id));
      return this.#db.save(tx, this.#ctx.node, { topic: row.topic, post: { ...post, delivery } });
    });
    if (signal) this.#publish(signal);
    return delivery;
  }

  async close(): Promise<void> {
    this.#stop.abort();
    await Promise.allSettled(this.#sending.values());
  }
}
