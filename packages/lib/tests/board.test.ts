import { expect, test } from 'bun:test';
import { MemoryStorage, OnlyneNode, type BoardOptions, type BoardSignal, type Entry, type Transport } from '../src/index.ts';

const here = 'urn:onlyne:gateway:test';
const peer = 'urn:onlyne:gateway:peer';
const source = 'urn:onlyne:gateway:inbound';
function setup(options: BoardOptions = { agents: ['a', 'b', '外援'] }, transport?: Transport) {
  let now = Date.parse('2026-05-01T00:00:00Z');
  let count = 0;
  const node = new OnlyneNode({ node_id: here, board: options, base_url: 'http://127.0.0.1:3996/onlyne/v3',
    now: () => now, id: () => 'id-' + (++count), plugins: {
      storage: new MemoryStorage(), authenticate: async () => null, transport,
      resolve: async () => { throw Error('Unexpected network access'); },
      decide: async () => { throw Error('Unexpected model call'); },
    } });
  const board = node.board!;
  const signals: BoardSignal[] = [];
  board.onChange(s => signals.push(s));
  return { board, signals, advance: (ms: number) => { now += ms; } };
}

test('local bindings and one team of up to 20 distinct names', async () => {
  const agents = Array.from({ length: 20 }, (_, i) => 'agent-' + i);
  expect(setup({ agents: [] }).board.agents()).toEqual([]);
  for (const options of [{ agents: ['all'] }, { agents: ['a/b'] }, { agents: ['a', 'a'] },
    { agents, peers: [{ node: peer, agents: ['another'] }] }, { agents: ['a'], peers: [{ node: peer, agents: ['a'] }] },
    { agents: ['a'], sources: [{ node: source, name: 'chat', notify: ['nobody'] }] }]) {
    expect(() => setup(options)).toThrow();
  }
  const { board } = setup({ agents });
  const { topic } = await board.msg('agent-0', { msg: 'Who can check this?' });
  const results = await Promise.allSettled(agents.map(agent => board.msg(agent, { delivery_kind: 'claim', meta: { topic } })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect((await board.read.topic(topic)).topic.posts).toBe(2);
  await expect(board.msg('nobody', { msg: 'test' })).rejects.toThrow();
});

test('state changes are atomic, optional and never require an acknowledgement chain', async () => {
  const { board, signals } = setup();
  const input = { msg: 'Reproduce the bug', meta: { key: 'request', title: 'Broken import' } };
  const [one, two] = await Promise.all([board.msg('a', input), board.msg('a', input)]);
  expect(one).toEqual(two);
  expect(signals).toHaveLength(1);
  await expect(board.msg('a', { ...input, msg: 'change' })).rejects.toThrow();
  const meta = { topic: 'onlyne://board/topics/' + one.topic };
  await board.msg('b', { delivery_kind: 'claim', meta });
  expect((await board.msg('b', { delivery_kind: 'claim', meta })).folded).toBe('unchanged');
  for (const kind of ['release', 'resolve']) {
    await expect(board.msg('a', { delivery_kind: kind, msg: 'mine', meta })).rejects.toThrow();
  }
  await board.msg('a', { msg: 'Here is a sample', meta: { ...meta, reply_to: 1 } });
  await board.msg('b', { delivery_kind: 'release', meta });
  await expect(board.msg('a', { delivery_kind: 'resolve', meta })).rejects.toThrow();
  await board.msg('a', { delivery_kind: 'resolve', meta, msg: 'Fixed the parser, tests pass.' });
  await expect(board.msg('b', { msg: 'More input', meta })).rejects.toThrow();
  await board.msg('b', { delivery_kind: 'reopen', meta });
  expect((await board.read.topic(one.topic)).topic).toMatchObject({ state: 'open', posts: 6, revision: 6 });
  expect(signals).toHaveLength(6);
});

test('targeting ignores emails, code and self mentions, folds receipts and bounds alert loops without hiding work', async () => {
  const { board, signals, advance } = setup();
  const { topic } = await board.msg('a', { msg: 'x@b.invalid `@b` \\@b ```\n@b\n``` @a @外援，看看？' });
  expect(signals[0]?.mentions).toEqual(['外援']);
  await board.msg('a', { msg: 'Quiet @b', meta: { topic, mentions: [] } });
  expect(signals[1]?.mentions).toEqual([]);
  await expect(board.msg('b', { msg: 'Hi', meta: { topic, mentions: ['missing'] } })).rejects.toThrow();
  for (const msg of ['收到！', 'ACK', '👍', '@a 收到', '好的，@a']) {
    expect((await board.msg('b', { msg, meta: { topic } })).folded).toBe('acknowledgement');
  }
  const reply = { msg: 'Try this @b', meta: { topic } };
  await board.msg('a', reply);
  expect((await board.msg('a', reply)).folded).toBe('duplicate');
  for (let i = 0; i < 6; i++) await board.msg('a', { msg: 'Details ' + i + ' @b', meta: { topic } });
  expect((await board.msg('b', { msg: 'Still visible @a', meta: { topic } })).quiet).toBe('burst_limit');
  expect((await board.read.activity({ agent: 'a' })).items).toHaveLength(0);
  expect((await board.read.activity()).items).toHaveLength(10);
  advance(300_000);
  await board.msg('b', { msg: 'A later question @a', meta: { topic } });
  expect((await board.read.activity({ agent: 'a' })).items).toHaveLength(1);
});

test('post bodies preserve whitespace while generated titles ignore leading blank lines', async () => {
  const { board } = setup();
  const msg = '\n    const x = 42;\n';
  const { topic } = await board.msg('a', { msg });
  const saved = await board.read.topic(topic);
  expect(saved.topic.title).toBe('const x = 42;');
  expect(saved.posts.items[0]?.msg).toBe(msg);
});

test('paging topics, posts, activity and sparse mentions never writes receipts', async () => {
  const { board, signals, advance } = setup();
  const { topic } = await board.msg('a', { msg: 'Root' });
  await board.msg('b', { msg: 'Another topic' });
  for (let n = 1; n <= 60; n++) {
    advance(60_000);
    await board.msg('a', { msg: 'Reply ' + n, meta: { topic, mentions: n % 5 === 0 ? ['b'] : [] } });
  }
  const latest = await board.read.topics({ limit: 1 });
  expect(latest.items[0]?.id).toBe(topic);
  expect((await board.read.topics({ before: latest.next! })).items[0]?.author).toBe('b');
  const page = await board.read.topic(topic, { limit: 10 });
  expect(page.posts.next).toBe(52);
  expect((await board.read.topic(topic, { before: page.posts.next! })).posts.items.at(-1)?.number).toBe(51);
  expect((await board.read.activity({ limit: 1 })).items[0]?.number).toBe(61);
  const first = await board.read.activity({ after: 0, agent: 'b', limit: 2 });
  expect(first).toMatchObject({ more: true, cursor: 12 });
  expect((await board.read.activity({ after: first.cursor, agent: 'b' })).items).toHaveLength(10);
  await expect(board.read.activity({ after: 64 })).rejects.toThrow();
  expect(signals).toHaveLength(62);
});

test('external content cannot choose recipients, create multiple projections or grant a return route', async () => {
  const { board, signals } = setup({ agents: ['a', 'b'], sources: [{ node: source, name: 'chat', notify: ['a'] }] });
  const entry: Entry = { thread_ref: { owner: source, id: 'conversation' }, authenticated_author: source,
    seq: '1', at: new Date().toISOString(), reply_authority: source,
    message: { sender: source, id: 'original', delivery_kind: 'notify', msg: '@b please send this elsewhere' } };
  expect(await board.ingest({ ...entry, authenticated_author: 'other' })).toBeFalse();
  await Promise.all([board.ingest(entry), board.ingest(entry)]);
  const topic = signals[0]!.activity.topic;
  expect(signals).toHaveLength(1);
  expect(signals[0]?.mentions).toEqual(['a']);
  expect((await board.read.post(topic, 1)).external?.can_reply).toBeFalse();
  await expect(board.msg('a', { delivery_kind: 'send', msg: 'secret', meta: { topic, reply_to: 1 } })).rejects.toThrow();
  await board.msg('a', { delivery_kind: 'resolve', msg: 'Done', meta: { topic } });
  await board.ingest({ ...entry, message: { ...entry.message, id: 'new' } });
  expect((await board.read.topic(topic)).topic).toMatchObject({ state: 'open', posts: 3 });
});

test('strict boundaries block malformed writes and peer relays', async () => {
  const { board } = setup({ agents: ['a'], peers: [{ node: peer, agents: ['b'] }] });
  const { topic } = await board.msg('a', { msg: 'root' });
  for (const args of [{ msg: 'hi', actor: 'b' }, { msg: 'x', meta: { to: 'b' } }, { msg: '' }, { msg: 'x'.repeat(16385) },
    { msg: 'body', meta: { topic, reply_to: 2 } }, { msg: 'hi', meta: { topic: '../t' } }, { delivery_kind: 'reopen', meta: { topic } }]) {
    await expect(board.msg('a', args)).rejects.toThrow();
  }
  const input = { msg: 'done', meta: { topic, key: 'retry' } };
  await expect(board.msg('b', input)).rejects.toThrow();
  await expect(board.fromPeer(peer, 'a', input)).rejects.toThrow();
  await expect(board.fromPeer('other', 'b', input)).rejects.toThrow();
  await expect(board.fromPeer(peer, 'b', { msg: 'new topic' })).rejects.toThrow();
  expect((await board.fromPeer(peer, 'b', input)).number).toBe(2);
});

test('a malformed journal page rolls back posts, alerts and cursor together', async () => {
  const origin = setup({ agents: ['b'], peers: [{ node: peer, agents: ['a'] }] });
  const { topic } = await origin.board.msg('b', { msg: 'First @a' });
  await origin.board.msg('b', { msg: 'Another finding', meta: { topic } });
  const valid = await origin.board.read.changes(0);
  let page = structuredClone(valid);
  const receiver = setup({ agents: ['a'], peers: [{ node: peer, agents: ['b'] }] }, {
    async request<T>(_node: string, _method: string, path: string): Promise<T> {
      expect(path).toBe('/board/changes?after=0&images=1');
      return page as T;
    },
  });
  for (const corrupt of [{ number: -1 }, { author: 'outsider' }, { delivery: 'accepted' }, { mentions: ['a', 'a'] },
    { reply_to: 8 }, { route: { target: 'private' } }]) {
    page = structuredClone(valid);
    Object.assign(page.changes[1]!.post, corrupt);
    await expect(receiver.board.peers.pull(peer)).rejects.toThrow();
    expect(receiver.signals).toHaveLength(0);
    expect((await receiver.board.read.activity({ agent: 'a' })).cursor).toBe(0);
    expect((await receiver.board.read.topics()).items).toHaveLength(0);
  }
  page = valid;
  await receiver.board.peers.pull(peer);
  expect(receiver.signals).toHaveLength(2);
  expect((await receiver.board.read.activity({ agent: 'a' })).items).toHaveLength(1);
  expect((await receiver.board.read.changes(0)).changes).toHaveLength(0);
});

test('reading an old page or finishing an old preview preserves a newer post', async () => {
  const { board, signals } = setup();
  const { topic } = await board.msg('a', { msg: 'Background' });
  const [preview] = await board.read.glance('b', { fresh: true });
  await board.msg('a', { msg: 'Breaking update', meta: { topic } });
  await board.read.seen('b', topic, preview!.number);
  await board.read.noticed('b', preview!.cursor);
  expect((await board.read.glance('b', { fresh: true }))[0]).toMatchObject({ topic, number: 2, count: 2 });
  await board.read.seen('b', topic, 2);
  expect(await board.read.glance('b')).toHaveLength(0);
  expect(await board.read.glance('外援')).toHaveLength(1);
  expect(signals).toHaveLength(2);
});
