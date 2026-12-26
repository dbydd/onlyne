/** Real MCP gateway links, real chat clients and an isolated, in-memory IM connector. */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImGateway, type ImGateway } from '@onlyne/im-gateway';
import { INBOX, ROOT, TOPICS, MENTION_EVENT, startBoardGateway } from '../src/index.ts';
import { config, connect, deadline, msg, read, until } from './helpers.ts';

const A = 'urn:onlyne:gateway:one', B = 'urn:onlyne:gateway:two', CHAT = 'urn:onlyne:gateway:chat';
const NEXT = 'urn:onlyne:gateway:next';
let chat: ImGateway | undefined;
const imHttp = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: req => chat?.fetch(req) ?? new Response(null, { status: 503 }) });
const url = 'http://127.0.0.1:' + imHttp.port + '/mcp/gateway';
const b = await startBoardGateway(config(B, 'bob'), { storage: 'memory' });
const aConfig = config(A, 'alice');
aConfig.board.peers = [{ node: B, agents: ['bob'], url: b.endpoints.gateway }];
aConfig.board.sources = [{ name: 'support', node: CHAT, url, notify: ['bob'], allow_send: true }];
aConfig.resources = [{ name: 'help', owner: CHAT, id: 'script-room', operations: ['label'], log: true }];
const a = await startBoardGateway(aConfig, { storage: 'memory' });
const next = await startBoardGateway({ ...config(NEXT, 'next'),
  board: { agents: ['next'], sources: [{ name: 'support', node: CHAT, url }] } }, { storage: 'memory' });
const alice = await connect(a.url, 'alice');
const bob = await connect(b.url, 'bob');
const sent: { text: string; conversation: string; reply_to?: string }[] = [];
const labels: unknown[] = [];
const media = await mkdtemp(join(tmpdir(), 'onlyne-images-'));
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const picture = { mimeType: 'image/png', data: png, alt: 'Diagram' };
try {
  assert.equal((await fetch(a.url + '/mcp/bob')).status, 404);
  const unsigned = await fetch(a.url + '/onlyne/v3/board/changes?after=0', { headers: { 'Onlyne-Actor': B } });
  assert.equal(unsigned.status, 404);
  assert.equal((await fetch(a.endpoints.gateway, { headers: { 'Onlyne-Actor': 'unknown', 'Onlyne-Target': A } })).status, 403);
  assert.equal((await fetch(a.endpoints.gateway, { headers: { 'Onlyne-Actor': B, 'Onlyne-Target': A, 'X-Forwarded-For': '10.0.0.1' } })).status, 403);
  const original = await msg(alice.client, { msg: 'A private design note', meta: { title: 'Launch plan' } });
  // A missed hint, more than one page of offline work and a second sync recover exactly once.
  for (let i = 0; i < 26; i++) await a.host.board.msg('alice', { msg: 'finding ' + i, meta: { topic: original.topic } });
  assert.equal((await b.host.board.read.topics()).items.length, 0);
  await b.host.directory.link({ node: A, agents: ['alice'], url: a.endpoints.gateway });
  await b.host.board.peers.sync();
  await b.host.board.peers.sync();
  assert.equal((await read(bob.client, original.uri)).topic.posts, 27);
  assert.equal((await b.host.board.read.activity()).cursor, 27);
  assert.equal((await b.host.board.read.changes(0)).changes.length, 0);
  const meta = { topic: original.uri, key: 'race' };
  const claim = { delivery_kind: 'claim', meta };
  const results = await Promise.all([alice, bob].map(v => v.client.callTool({ name: 'msg', arguments: claim })));
  assert.equal(results.filter(result => !result.isError).length, 1);
  const winner = results[0]!.isError ? bob : alice;
  assert.equal((await msg(winner.client, claim)).number, 28);
  await msg(winner.client, { delivery_kind: 'release', meta: { topic: original.topic } });
  await until(async () => (await b.host.board.read.topic(original.topic)).topic.state === 'open', 'release across replicas');
  const remote = { msg: 'Proof is in the test output', meta: { topic: original.uri, key: 'retry-1' } };
  const receipt = await msg(bob.client, remote);
  assert.deepEqual(await msg(bob.client, remote), receipt);
  assert.equal((await read(bob.client, receipt.uri)).posts.items.at(-1).author, 'bob');
  assert.equal((await msg(bob.client, { ...remote, msg: 'other' }, true)).code, 'id_conflict');
  const other = await msg(bob.client, { msg: 'Second topic' });
  await until(async () => (await a.host.board.read.topics()).items.length === 2, 'reverse hint');
  assert.equal((await read(alice.client, other.uri)).topic.author, 'bob');
  await assert.rejects(b.host.node.transport.request(A, 'POST', '/board/msg', { agent: 'alice', input: remote }));
  assert.ok(!JSON.stringify(await read(bob.client, ROOT)).includes('urn:onlyne:'));
  console.log('ok - MCP peer journals, missed hints, single-writer claim, retry and one-hop routing');

  const photo = await msg(bob.client, { meta: { images: [picture] } });
  await until(async () => (await a.host.board.read.topics()).items.some(t => t.id === photo.topic), 'image replication');
  const page = await read(alice.client, photo.uri);
  assert.equal(page.topic.title, picture.alt);
  const imageUri = photo.uri + '/posts/1/images/1';
  const legacy = await a.host.node.transport.request<{ changes: { topic: { id: string }; post: { msg: string } }[] }>(B, 'GET', '/board/changes?after=0');
  const fallback = legacy.changes.find(item => item.topic.id === photo.topic)!;
  assert.equal(fallback.post.msg, '[图片]');
  assert.ok(!('images' in fallback) && !('images' in fallback.post));
  assert.deepEqual(page.posts.items[0].images, [{ uri: imageUri, mimeType: picture.mimeType, alt: picture.alt }]);
  assert.deepEqual((await alice.client.readResource({ uri: imageUri })).contents, [{ uri: imageUri, mimeType: picture.mimeType, blob: png }]);
  const ackPhoto = await msg(alice.client, { msg: 'ok', meta: { topic: photo.uri, images: [picture] } });
  assert.equal(ackPhoto.number, 2);
  await assert.rejects(alice.client.readResource({ uri: photo.uri + '/posts/1/images/2' }));
  await msg(bob.client, { meta: { images: [{ ...picture, data: 'bm90YW5pbWFnZQ==' }] } }, true);
  console.log('ok - image-only topics, lazy MCP blob reads, remote replies and invalid image rejection');

  await writeFile(join(media, 'diagram'), Buffer.from(png, 'base64'));
  chat = await createImGateway({ node: { id: CHAT }, media_dir: media, server: { bind: '127.0.0.1', port: imHttp.port! },
    links: { [A]: a.endpoints.gateway, [NEXT]: next.endpoints.gateway }, storage_path: '', channel: { platform: 'script', conversation: 'room', assignee: A } }, {
    storage: 'memory', factories: { script: async () => ({
      platform: 'script', start: async () => {}, stop: async () => {}, onEvent() {},
      operations: ['label'],
      async operate(operation, data) {
        labels.push([operation, data]);
        return { state: 'committed' };
      },
      async send(request) {
        sent.push({ text: request.text, conversation: request.conversation, reply_to: request.reply_to });
        return { state: 'committed', message_id: 'outbound' };
      },
    }) },
  });
  await assert.rejects(chat.node.transport.request(A, 'GET', '/board/changes?after=0'));
  const push = await bob.events.subscribe({ name: MENTION_EVENT, delivery: 'push' });
  const incoming = push[Symbol.asyncIterator]().next();
  const event = { platform: 'script', source_id: 'm1', conversation: 'room', kind: 'message' as const, from: 'visitor',
    text: '@alice can you help?', attachments: [
      { kind: 'image' as const, platform_handle: 'private-token', path: join(media, 'diagram') },
      { kind: 'image' as const, platform_handle: 'not-downloaded' },
    ], message_handle: 'original-quote', at: new Date().toISOString() };
  await chat.receive(event);
  await chat.receive(event);
  await until(async () => {
    await a.host.node.client.reconcile();
    return (await a.host.board.read.topics()).items.some(t => t.source === 'support');
  }, 'IM projection');
  const notice = await deadline(incoming);
  const topic = notice.value!.data.topic as string;
  const uri = TOPICS + '/' + topic;
  const discussion = await read(bob.client, uri);
  assert.equal(discussion.topic.posts, 1);
  assert.equal(discussion.posts.items[0].external.from, 'visitor');
  assert.equal(discussion.posts.items[0].external.can_reply, true);
  assert.equal(discussion.posts.items[0].external.attachments, 2);
  assert.equal(discussion.posts.items[0].images.length, 1);
  const [attachment] = (await bob.client.readResource({ uri: discussion.posts.items[0].images[0].uri })).contents;
  assert.ok(attachment && 'blob' in attachment && attachment.blob === png);
  assert.ok(!JSON.stringify(discussion).includes('private-token') && !JSON.stringify(discussion).includes(media));
  assert.ok(!JSON.stringify(discussion).includes('original-quote'));
  assert.ok(!JSON.stringify(discussion).includes(CHAT));
  assert.deepEqual((await read(alice.client, INBOX)).items, []);
  await msg(alice.client, { msg: 'Private analysis', meta: { topic, reply_to: 1 } });
  await chat.maintain();
  assert.equal(sent.length, 0);
  const answer = { delivery_kind: 'send', msg: 'Public reply', meta: { topic, reply_to: 1, key: 'reply-1' } };
  const reply = await msg(bob.client, answer);
  assert.equal(reply.delivery, 'accepted');
  assert.deepEqual(await msg(bob.client, answer), reply);
  assert.equal((await msg(alice.client, answer, true)).code, 'conflict');
  await chat.maintain();
  await chat.maintain();
  assert.deepEqual(sent, [{ text: 'Public reply', conversation: 'room', reply_to: 'original-quote' }]);
  assert.equal((await read(bob.client, uri)).posts.items.at(-1).delivery, 'accepted');
  const mounted = await read(alice.client, ROOT + '/resources/help');
  assert.deepEqual(mounted.operations, ['label']);
  assert.ok(!JSON.stringify(mounted).includes(CHAT));
  assert.equal((await read(alice.client, mounted.log)).items.length, 1);
  const resource = ROOT + '/resources/help';
  const operation = { resource, operation: 'label', revision: mounted.revision, data: { label: 'solved' } };
  const action = await msg(alice.client, { delivery_kind: 'operate', meta: operation });
  assert.equal(action.state, 'committed');
  assert.equal((await read(alice.client, action.uri)).state, 'committed');
  assert.equal((await msg(alice.client, { delivery_kind: 'operate', meta: { ...operation, operation: 'send' } }, true)).code, 'forbidden');
  assert.equal((await msg(alice.client, { delivery_kind: 'operate', meta: { ...operation, revision: 'old' } }, true)).code, 'revision_conflict');
  assert.deepEqual(labels, [['label', operation.data]]);
  await assert.rejects(read(bob.client, ROOT + '/resources/help'));
  await push.cancel();
  console.log('ok - MCP IM intake, independent alerts, quoted outbound reply, no internal leaks, mounted reads');

  // An old reply permit does not survive a dynamic handover, even if the old board is still online.
  await chat.receive({ ...event, source_id: 'm2', message_handle: 'second-quote', text: 'New question' });
  await until(async () => {
    await a.host.node.client.reconcile();
    return (await a.host.board.read.topic(topic)).topic.posts === 4;
  }, 'second projection');
  const moved = await a.host.node.transport.request<{ state: string }>(CHAT, 'POST',
    '/resources/' + encodeURIComponent(CHAT) + '/script-room/operations', {
      idempotency_key: 'move', retry_until: new Date(Date.now() + 30_000).toISOString(), operation_id: 'handover-1',
      operation: 'handover', expected_revision: mounted.revision,
      data: { target: next.host.node.auth.actor, handover_deadline: new Date(Date.now() + 15_000).toISOString() },
    });
  assert.equal(moved.state, 'committed');
  const stale = await msg(alice.client, { delivery_kind: 'send', msg: 'Wrong handler', meta: { topic, reply_to: 4 } });
  assert.equal(stale.delivery, 'refused');
  await chat.maintain();
  assert.equal(sent.length, 1);
  await chat.receive({ ...event, source_id: 'm3', message_handle: 'third-quote', text: 'After handover' });
  await until(async () => {
    await next.host.node.client.reconcile();
    return (await next.host.board.read.topics()).items.some(item => item.source === 'support');
  }, 'handover projection');
  console.log('ok - mounted operation allowlist, revision checks, status URI and current IM handler enforcement');
} finally {
  await Promise.all([alice.client.close(), bob.client.close()]);
  await chat?.stop();
  await imHttp.stop(true);
  await Promise.all([a.close(), b.close(), next.close()]);
  await rm(media, { recursive: true, force: true });
}
