import { fail } from './core.ts';
import { boardImages } from './board-images.ts';
import { list, shape, string } from './validation.ts';
import type { BoardInput, BoardKind, BoardOptions } from './board-types.ts';

export const BOARD_KINDS = ['post', 'claim', 'release', 'resolve', 'reopen', 'send'] as const;
export const BOARD_ID = /^[a-zA-Z0-9_-]{1,64}$/;
export const BOARD_ALIAS = /^[\p{L}\p{N}_-]{1,40}$/u;
export const BOARD_TEXT_LIMIT = 16_384;
const TOPIC_PREFIX = 'onlyne://board/topics/';

export function boardRoster(node: string, options: BoardOptions): Map<string, string> {
  const members = new Map<string, string>();
  const nodes = new Set<string>();
  for (const group of [{ node, agents: options.agents }, ...options.peers ?? []]) {
    if (!group.node || nodes.has(group.node)) fail('invalid_request', 'Every board gateway needs a distinct identity.');
    nodes.add(group.node);
    for (const alias of group.agents) {
      if (typeof alias !== 'string' || !BOARD_ALIAS.test(alias) || alias === 'all' || members.has(alias)) {
        fail('invalid_request', 'Use unique agent names, up to 40 letters, digits, underscores or hyphens. The name all is reserved.');
      }
      members.set(alias, group.node);
    }
  }
  if (members.size > 20) fail('invalid_request', 'A board supports at most 20 roles.');
  const sources = new Set<string>();
  for (const source of options.sources ?? []) {
    if (!source.node || nodes.has(source.node) || typeof source.name !== 'string' || !BOARD_ALIAS.test(source.name) || sources.has(source.name)
      || source.notify?.some(name => !members.has(name))) fail('invalid_request', 'Check the source name, gateway and notification recipients.');
    nodes.add(source.node);
    sources.add(source.name);
  }
  return members;
}

/** Preserve complete Unicode characters at the end of a bounded label or excerpt. */
export function excerpt(text: string, length: number): string {
  const value = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(value) ? value.slice(0, -1) : value;
}

/** The board's deterministic SystemOne policy. A route never comes from the post body. */
export function boardInput(value: unknown): BoardInput {
  const input = shape(value, 'msg', ['delivery_kind', 'msg', 'meta']);
  const kind = input.delivery_kind === undefined ? 'post' : string(input.delivery_kind, 'delivery_kind') as BoardKind;
  if (!BOARD_KINDS.includes(kind)) fail('invalid_request', 'Unknown board action.');
  const raw = shape(input.meta === undefined ? {} : input.meta, 'meta', ['title', 'topic', 'reply_to', 'mentions', 'key', 'images']);
  const meta: NonNullable<BoardInput['meta']> = {};
  if (raw.images !== undefined) {
    if (kind !== 'post') fail('invalid_request', 'Images are supported on board posts only.');
    meta.images = boardImages(raw.images);
  }
  const text = input.msg === undefined ? '' : input.msg;
  if (typeof text !== 'string' || (!text.trim() && !meta.images && !['claim', 'release', 'reopen'].includes(kind))) {
    fail('invalid_request', 'Provide the question, contribution or result in msg.');
  }
  if (text.length > BOARD_TEXT_LIMIT) fail('payload_too_large', 'Post exceeds 16384 characters.');
  if (raw.topic !== undefined) {
    const topic = string(raw.topic, 'meta.topic');
    meta.topic = topic.startsWith(TOPIC_PREFIX) ? topic.slice(TOPIC_PREFIX.length) : topic;
    if (!BOARD_ID.test(meta.topic)) fail('invalid_request', 'Use the topic id or its canonical URI.');
  } else if (kind !== 'post' || raw.reply_to !== undefined) fail('invalid_request', 'This action needs meta.topic.');
  if (raw.title !== undefined) {
    meta.title = string(raw.title, 'meta.title').trim();
    if (meta.topic || !meta.title || meta.title.length > 160 || /[\r\n]/.test(meta.title)) {
      fail('invalid_request', 'Only a new topic takes a one-line title of 1–160 characters.');
    }
  }
  if (raw.reply_to !== undefined) {
    if (typeof raw.reply_to !== 'number' || !Number.isSafeInteger(raw.reply_to) || raw.reply_to < 1) {
      fail('invalid_request', 'meta.reply_to must be a post number in this topic.');
    }
    meta.reply_to = raw.reply_to;
  }
  if (kind === 'send' && (!meta.reply_to || raw.mentions !== undefined)) {
    fail('invalid_request', 'An external send needs the inbound post number in meta.reply_to and no mentions.');
  }
  if (raw.mentions !== undefined) {
    meta.mentions = [...new Set(list(raw.mentions, 'meta.mentions', string))];
    if (meta.mentions.length > 20) fail('invalid_request', 'Too many mentions.');
  }
  if (raw.key !== undefined) {
    meta.key = string(raw.key, 'meta.key');
    if (meta.key.length > 128) fail('invalid_request', 'meta.key is too long.');
  }
  return { delivery_kind: kind, msg: text, meta };
}

/** Inline mentions are convenience syntax. Explicit mentions (including []) override them. */
export function mentions(input: BoardInput, actor: string, roster: ReadonlyMap<string, string>, aliases?: ReadonlyMap<string, string>): string[] {
  if (input.delivery_kind === 'send') return [];
  const targets = new Set<string>();
  if (input.meta?.mentions !== undefined) {
    for (const raw of input.meta.mentions) {
      const name = aliases?.get(raw) ?? raw;
      if (!roster.has(name)) fail('invalid_request', 'Unknown recipient. See onlyne://board/agents.');
      targets.add(name);
    }
  } else {
    const prose = input.msg.replace(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g, ' ');
    for (const hit of prose.matchAll(/(?<![\p{L}\p{N}_.+\\@-])@([\p{L}\p{N}_-]+)/gu)) {
      const target = aliases?.get(hit[1]!) ?? hit[1]!;
      if (roster.has(target)) targets.add(target);
    }
  }
  targets.delete(actor);
  return [...targets];
}

/** Never require or propagate receipt-only replies. Keep substantive and quoted text intact. */
export function acknowledgement(text: string): boolean {
  const body = text.replace(/(^|[\s,，])@[\p{L}\p{N}_-]+/gu, '$1').replace(/^[\s,，]+|[\s,，.!。！]+$/gu, '');
  return /^(?:ack(?:nowledged)?|ok(?:ay)?|got it|收到|已收(?:到)?|已阅|好的|明白(?:了)?|\+1|👍)$/iu.test(body);
}
