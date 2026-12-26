import { ProtocolError, ResourceNotFoundError } from '@modelcontextprotocol/server';
import { BOARD_ALIAS, BOARD_ID, OnlyneError, type BoardGlance, type BoardImage, type BoardPost, type BoardTopic } from '@onlyne/lib';
import { MOUNT_ROOT, mountUri, readMount } from './mounts.ts';
import type { OnlyneHost } from './node.ts';

export const ROOT = 'onlyne://board';
export const TOPICS = ROOT + '/topics';
export const INBOX = ROOT + '/inbox';
export const ACTIVITY = ROOT + '/activity';
export const GLANCE = ROOT + '/glance';
export const topicUri = (id: string) => TOPICS + '/' + id;
export const postUri = (id: string, n: number) => topicUri(id) + '/posts/' + n;
export const asRole = (uri: string, role?: string) => role ? uri + (uri.includes('?') ? '&' : '?') + 'role=' + encodeURIComponent(role) : uri;
const mimeType = 'application/json';
const resource = (uri: string, name: string, description: string) => ({ uri, name, description, mimeType });
export const RESOURCES = [
  resource(ROOT, 'Board', 'Your name, team and links. Start here.'),
  resource(ROOT + '/agents', 'Team', 'Names you can mention. There is no broadcast mention.'),
  resource(INBOX, 'Mentions', 'Your alerts. Read the linked posts for context. No reply is required.'),
  resource(MOUNT_ROOT, 'Resources', 'Available services and their allowed operations.'),
];
const template = (uriTemplate: string, name: string, description: string) => ({ uriTemplate, name, description, mimeType });
export function templates(host: OnlyneHost) {
  const mounts = host.config.resources ?? [];
  return [
    template(TOPICS + '{?state,author,before,limit}', 'Filter topics', 'Filter by open, claimed or resolved and by author. Follow next for older results.'),
    template(ROOT + '{?role}', 'Identity', 'Look up a role and its personal links.'),
    template(TOPICS + '/{topic}{?role,before,limit}', 'Topic', 'Latest posts in reading order. Add role to mark read.'),
    template(TOPICS + '/{topic}/posts/{number}{?role}', 'Post', 'One numbered contribution.'),
    { uriTemplate: TOPICS + '/{topic}/posts/{number}/images/{index}', name: 'Image', description: 'Raster image linked from a post, numbered from 1.' },
    template(ACTIVITY + '{?after,limit}', 'Catch up', 'Recent activity or all changes after a numeric cursor.'),
    template(GLANCE + '{?role,limit}', 'Glance', 'Up to five other unread discussions. No wake-up or response expected.'),
    template(INBOX + '{?role,after,limit}', 'Catch up on mentions', 'Use your role. Set after=0 to start at the beginning.'),
    ...mounts.flatMap(m => [
      ...(m.log ? [template(mountUri(m.name) + '/log{?after,limit}', m.name + ' log', 'Recent events or events after an event id.'),
        template(mountUri(m.name) + '/log/{event}', m.name + ' event', 'Read a single event.')] : []),
      ...(m.operations.length ? [template(mountUri(m.name) + '/operations/{id}', m.name + ' operation', 'Check an operation returned by msg.')] : []),
    ]),
  ];
}

function summary({ alert_count, last_alert_at, ...topic }: BoardTopic) {
  return { ...topic, uri: topicUri(topic.id) };
}

function publicPost(id: string, post: BoardPost) {
  if (!post.images) return post;
  return { ...post, images: post.images.map((info, i) => ({ ...info, uri: postUri(id, post.number) + '/images/' + (i + 1) })) };
}

class ImageResource {
  constructor(readonly image: BoardImage) {}
}

export function preview({ topic, title, count, author }: BoardGlance) {
  return { uri: topicUri(topic), title, count, author };
}

function invalid(): never { throw new ProtocolError(-32602, 'Invalid board URI, filter or cursor. See resources/templates/list.'); }
function integer(value: string, min = 1, max = Number.MAX_SAFE_INTEGER): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) invalid();
  return Number(value);
}
function query(params: URLSearchParams, allowed: string[]): void {
  for (const key of params.keys()) {
    if (!allowed.includes(key) || params.getAll(key).length !== 1 || !params.get(key)) invalid();
  }
}
function next(base: string, params: URLSearchParams, cursor: number | null, key = 'before'): string | null {
  if (cursor === null) return null;
  const search = new URLSearchParams(params);
  search.set(key, String(cursor));
  return base + '?' + search;
}
function pathSegment(segment: string): string {
  let decoded: string;
  try { decoded = decodeURIComponent(segment); } catch { invalid(); }
  if (!decoded || decoded === '.' || decoded === '..' || /[\/\x00-\x1f]/.test(decoded)) invalid();
  return decoded;
}

/** Literal authority and path matching before decoding prevents URL dot-segment or slash normalization. */
async function read(host: OnlyneHost, agent: string | undefined, uri: string): Promise<unknown> {
  const { board, config } = host;
  const mounts = config.resources ?? [];
  if (uri.length > 2048 || /[\s#\\]|%(?![\da-f]{2})/i.test(uri)) invalid();
  const [base, search, extra] = uri.split('?');
  if (!base || extra !== undefined || search === '' || (base !== ROOT && !base.startsWith(ROOT + '/'))) invalid();
  const params = new URLSearchParams(search);
  const selected = params.get('role') ?? undefined;
  if (selected !== undefined && (params.getAll('role').length !== 1 || !BOARD_ALIAS.test(selected) || selected === 'all')) invalid();
  function filters(keys: string[]) { query(params, [...keys, 'role']); }
  const route = base === ROOT ? [] : base.slice(ROOT.length + 1).split('/').map(pathSegment);
  const limit = (max: number) => params.has('limit') ? integer(params.get('limit')!, 1, max) : undefined;
  const before = () => params.has('before') ? integer(params.get('before')!) : undefined;
  if (base === ROOT || base === ROOT + '/agents') {
    filters([]);
    const team = { me: agent ?? null, agents: board.agents(), local: board.agents(true), aliases: board.aliases() };
    if (base !== ROOT) return team;
    return { ...team, topics: TOPICS, activity: ACTIVITY, inbox: agent ? asRole(INBOX, agent) : INBOX + '{?role}',
      glance: agent ? asRole(GLANCE, agent) : GLANCE + '{?role}', resources: MOUNT_ROOT };
  }
  if ((base === INBOX || base === GLANCE) && !agent) throw new ProtocolError(-32602, 'Add ?role=your-name to this personal resource.');
  if (base === GLANCE) {
    filters(['limit']);
    return { items: (await board.read.glance(agent!, { limit: limit(5) })).map(preview) };
  }
  if (base === ACTIVITY || base === INBOX) {
    filters(['after', 'limit']);
    const page = await board.read.activity({ agent: base === INBOX ? agent : undefined,
      after: params.has('after') ? integer(params.get('after')!, 0) : undefined, limit: limit(100) });
    return { ...page, items: page.items.map(item => ({ ...item, uri: asRole(postUri(item.topic, item.number), selected) })),
      next: next(base, params, page.cursor, 'after') };
  }
  if (base === TOPICS) {
    filters(['state', 'author', 'before', 'limit']);
    const state = params.get('state') ?? undefined;
    if (state !== undefined && state !== 'open' && state !== 'claimed' && state !== 'resolved') invalid();
    const author = params.get('author') ?? undefined;
    if (author && !BOARD_ALIAS.test(author.replace(/^@/, ''))) invalid();
    const page = await board.read.topics({ state, author: author && board.role(author), before: before(), limit: limit(50) });
    return { items: page.items.map(summary), next: next(base, params, page.next) };
  }
  const id = route[1];
  if (route[0] === 'topics' && id && BOARD_ID.test(id)) {
    if (route.length === 2) {
      filters(['before', 'limit']);
      const page = await board.read.topic(id, { before: before(), limit: limit(50) });
      const last = page.posts.items.at(-1);
      if (last && agent) await board.read.seen(agent, id, last.number);
      return { topic: summary(page.topic), posts: { items: page.posts.items.map(post => publicPost(id, post)), next: next(base, params, page.posts.next) } };
    }
    if (route.length === 4 && route[2] === 'posts') {
      filters([]);
      const post = await board.read.post(id, integer(route[3]!));
      if (agent) await board.read.seen(agent, id, post.number);
      return publicPost(id, post);
    }
    if (route.length === 6 && route[2] === 'posts' && route[4] === 'images') {
      filters([]);
      return new ImageResource(await board.read.image(id, integer(route[3]!), integer(route[5]!)));
    }
  }
  if (base === MOUNT_ROOT) {
    query(params, []);
    return { items: mounts.map(m => ({ name: m.name, uri: mountUri(m.name), operations: m.operations,
      ...(m.log ? { log: mountUri(m.name) + '/log' } : {}) })) };
  }
  if (route[0] === 'resources' && id) {
    const mount = mounts.find(m => m.name === id);
    if (mount && (route.length === 2 || (route[2] === 'log' && mount.log && route.length <= 4)
      || (route[2] === 'operations' && route.length === 4 && mount.operations.length))) {
      query(params, route[2] === 'log' && route.length === 3 ? ['after', 'limit'] : []);
      limit(100);
      return readMount(host.node, mount, route.slice(2), params);
    }
  }
  throw new ResourceNotFoundError(uri);
}

export async function readResource(host: OnlyneHost, agent: string | undefined, uri: string, glance?: ReturnType<typeof preview>[]) {
  try {
    const data = await read(host, agent, uri);
    if (data instanceof ImageResource) {
      return { contents: [{ uri, mimeType: data.image.mimeType, blob: data.image.data }] };
    }
    const body = glance?.length ? { ...data as object, glance } : data;
    return { contents: [{ uri, mimeType, text: JSON.stringify(body) }] };
  } catch (error) {
    if (error instanceof ProtocolError) throw error;
    if (error instanceof OnlyneError) {
      if (error.error.code === 'not_found') throw new ResourceNotFoundError(uri);
      if (error.error.code === 'cursor_expired') throw new ProtocolError(-32602, 'Cursor expired. Read the current page to reset.');
    }
    throw new ProtocolError(-32603, 'This resource is temporarily unavailable.');
  }
}

/** Clients can auto-subscribe every listed URI. Keep the noisy feeds and topics in URI templates. */
export async function listResources(host: OnlyneHost, cursor?: string, role?: string) {
  if (cursor !== undefined) invalid();
  const mounts = (host.config.resources ?? []).map(m => resource(mountUri(m.name), m.name, 'Mounted service and allowed operations.'));
  return { resources: [...RESOURCES.filter(row => role || row.uri !== INBOX), ...mounts] };
}
