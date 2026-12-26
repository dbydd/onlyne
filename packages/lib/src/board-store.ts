import { fail, key, requireValue } from './core.ts';
import { BOARD_ID } from './board-input.ts';
import type { Storage, Transaction } from './types.ts';
import type { BoardActivity, BoardChange, BoardGlance, BoardImage, BoardPage, BoardPost, BoardSignal, BoardTopic } from './board-types.ts';

export interface StoredTopic { home: string; bump: number; topic: BoardTopic }
export const topicKey = (id: string) => key('board', 'topic', id);
export const postKey = (id: string, n: number) => key('board', 'post', id, String(n));
const imageKey = (id: string, n: number, i: number) => key('board', 'image', id, String(n), String(i));
export const offsetKey = (peer: string) => key('board', 'offset', peer);
const HEAD = 'board/head';
const JOURNAL = 'board/journal';
const activityKey = (n: number) => 'board/activity/' + n;
const journalKey = (n: number) => JOURNAL + '/' + n;
const unseenKey = (agent: string, id: string) => key('board', 'unseen', agent, id);
const noticedKey = (agent: string) => key('board', 'noticed', agent);

export function boardNumber(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    fail('invalid_request', `Expected an integer in [${min}, ${max}].`);
  }
  return value;
}

/** A local cursor covers every visible change. Only home commits enter the peer journal. */
export class BoardStore {
  readonly storage: Storage;
  readonly node: string;
  readonly #agents: string[];
  constructor(storage: Storage, node: string, agents: string[]) {
    this.storage = storage;
    this.node = node;
    this.#agents = agents;
  }

  addReader(agent: string): void {
    if (!this.#agents.includes(agent)) this.#agents.push(agent);
  }

  async save(tx: Transaction, home: string, { topic, post, images }: BoardChange): Promise<BoardSignal> {
    if (!BOARD_ID.test(topic.id)) fail('invalid_request', 'The host must supply a URI-safe topic id.');
    const cursor = (await tx.get<number>(HEAD) ?? 0) + 1;
    const activity: BoardActivity = {
      cursor, topic: topic.id, number: post.number, kind: post.kind, author: post.author,
      title: topic.title, at: topic.updated_at, ...(post.delivery ? { delivery: post.delivery } : {}),
    };
    const targets = post.quiet === undefined ? post.mentions : [];
    await tx.put(HEAD, cursor);
    await tx.put(topicKey(topic.id), { home, bump: cursor, topic } satisfies StoredTopic);
    if (images) {
      for (const [i, image] of images.entries()) await tx.put(imageKey(topic.id, post.number, i + 1), image);
      post = { ...post, images: images.map(({ data, ...info }) => info) };
    }
    await tx.put(postKey(topic.id, post.number), post);
    await tx.put(activityKey(cursor), activity);
    // Only new posts count. A delivery transition must never create another alert or unread item.
    if (!post.delivery || post.delivery === 'pending') {
      for (const agent of this.#agents) {
        const slot = unseenKey(agent, topic.id);
        if (targets.includes(agent)) await tx.put(key('board', 'inbox', agent, String(cursor)), activity);
        if (agent === post.author || targets.includes(agent)) {
          await tx.delete(slot);
        } else if ((post.msg.trim() || images) && !post.quiet) {
          const prior = await tx.get<BoardGlance>(slot);
          await tx.put(slot, { cursor, topic: topic.id, title: Array.from(topic.title).slice(0, 64).join(''),
            author: post.author, number: post.number, count: (prior?.count ?? 0) + 1 } satisfies BoardGlance);
        }
      }
    }
    if (home === this.node) {
      const offset = (await tx.get<number>(JOURNAL) ?? 0) + 1;
      await tx.put(JOURNAL, offset);
      await tx.put(journalKey(offset), { topic, post } satisfies BoardChange);
    }
    return { activity, mentions: targets, created: topic.revision === 1 };
  }

  /** One row per unread topic. A passive preview is independent of the once-only hint watermark. */
  glance(agent: string, options: { fresh?: boolean; except?: string; limit?: number } = {}): Promise<BoardGlance[]> {
    return this.storage.transaction(async tx => {
      const after = options.fresh ? await tx.get<number>(noticedKey(agent)) ?? 0 : 0;
      const rows = await tx.scan<BoardGlance>(key('board', 'unseen', agent) + '/');
      return rows.map(row => row.value).filter(item => item.cursor > after && item.topic !== options.except)
        .sort((a, b) => b.cursor - a.cursor).slice(0, boardNumber(options.limit ?? 5, 1, 5));
    });
  }

  /** Advance only through the snapshot actually returned, never through a racing new post. */
  async noticed(agent: string, cursor: number): Promise<void> {
    await this.storage.transaction(async tx => {
      const slot = noticedKey(agent);
      if (boardNumber(cursor) > (await tx.get<number>(slot) ?? 0)) await tx.put(slot, cursor);
    });
  }

  async seen(agent: string, topic: string, through: number): Promise<void> {
    await this.storage.transaction(async tx => {
      const slot = unseenKey(agent, topic);
      const row = await tx.get<BoardGlance>(slot);
      if (row && row.number <= through) await tx.delete(slot);
    });
  }

  /** Bounded peer pages. A peer never receives another peer's journal. */
  changes(after: number, includeImages = true): Promise<{ changes: BoardChange[]; more: boolean }> {
    return this.storage.transaction(async tx => {
      const high = await tx.get<number>(JOURNAL) ?? 0;
      if (boardNumber(after) > high) fail('cursor_expired', 'The peer cursor is ahead of this journal.');
      const changes: BoardChange[] = [];
      for (let i = after + 1; i <= high && changes.length < 24; i++) {
        const { topic, post } = requireValue(await tx.get<BoardChange>(journalKey(i)));
        if (!post.images) { changes.push({ topic, post }); continue; }
        // Keep the journal small and bound each sync page to one image-bearing change.
        const { images, ...fields } = post;
        // Older peers reject unknown fields. Keep their cursor moving during a rolling upgrade.
        if (!includeImages) {
          changes.push({ topic, post: { ...fields, msg: fields.msg || '[图片]' } });
          continue;
        }
        const blobs: BoardImage[] = [];
        for (let j = 1; j <= images.length; j++) {
          blobs.push(requireValue(await tx.get<BoardImage>(imageKey(topic.id, post.number, j))));
        }
        changes.push({ topic, post: fields, images: blobs });
        break;
      }
      return { changes, more: after + changes.length < high };
    });
  }

  topics(options: { before?: number; limit?: number; state?: BoardTopic['state']; author?: string } = {}): Promise<BoardPage<BoardTopic>> {
    return this.storage.transaction(async tx => {
      const limit = boardNumber(options.limit ?? 20, 1, 50);
      const before = boardNumber(options.before ?? Number.MAX_SAFE_INTEGER, 1);
      const rows = (await tx.scan<StoredTopic>('board/topic/')).map(row => row.value)
        .filter(row => row.bump < before && (!options.state || row.topic.state === options.state)
          && (!options.author || row.topic.author === options.author))
        .sort((a, b) => b.bump - a.bump);
      return { items: rows.slice(0, limit).map(row => row.topic), next: rows.length > limit ? rows[limit - 1]!.bump : null };
    });
  }

  topic(id: string, options: { before?: number; limit?: number } = {}): Promise<{ topic: BoardTopic; posts: BoardPage<BoardPost> }> {
    return this.storage.transaction(async tx => {
      const { topic } = requireValue(await tx.get<StoredTopic>(topicKey(id)));
      const limit = boardNumber(options.limit ?? 20, 1, 50);
      const end = Math.min(topic.posts + 1, boardNumber(options.before ?? topic.posts + 1, 1));
      const start = Math.max(1, end - limit);
      const items: BoardPost[] = [];
      for (let i = start; i < end; i++) items.push(requireValue(await tx.get<BoardPost>(postKey(id, i))));
      return { topic, posts: { items, next: start > 1 ? start : null } };
    });
  }

  post(id: string, n: number): Promise<BoardPost> {
    return this.storage.transaction(async tx => requireValue(await tx.get<BoardPost>(postKey(id, boardNumber(n, 1)))));
  }

  image(id: string, n: number, i: number): Promise<BoardImage> {
    return this.storage.transaction(async tx => requireValue(await tx.get<BoardImage>(imageKey(id, boardNumber(n, 1), boardNumber(i, 1)))));
  }

  /** Without a cursor, return the latest page. An explicit after=0 starts at the beginning. */
  activity(options: { agent?: string; after?: number; limit?: number } = {}): Promise<{ items: BoardActivity[]; cursor: number; more: boolean }> {
    return this.storage.transaction(async tx => {
      const limit = boardNumber(options.limit ?? 20, 1, 100);
      const high = await tx.get<number>(HEAD) ?? 0;
      const after = boardNumber(options.after ?? 0);
      if (after > high) fail('cursor_expired', 'Read the current page to get a new cursor.');
      let items: BoardActivity[] = [];
      if (options.agent !== undefined) {
        const rows = await tx.scan<BoardActivity>(key('board', 'inbox', options.agent) + '/');
        items = rows.map(row => row.value).filter(row => row.cursor > after).sort((a, b) => a.cursor - b.cursor);
        items = options.after === undefined ? items.slice(-limit) : items.slice(0, limit + 1);
      } else {
        const begin = options.after ?? Math.max(0, high - limit);
        for (let i = begin + 1; i <= high && items.length <= limit; i++) {
          items.push(requireValue(await tx.get<BoardActivity>(activityKey(i))));
        }
      }
      const more = items.length > limit;
      return { items: items.slice(0, limit), cursor: more ? items[limit - 1]!.cursor : high, more };
    });
  }
}
