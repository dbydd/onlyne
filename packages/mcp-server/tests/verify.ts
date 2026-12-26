import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { ACTIVITY, GLANCE, INBOX, ROOT, TOPICS, MENTION_EVENT, startBoardGateway, loadConfig } from '../src/index.ts';
import { config, connect, deadline, msg, read, until } from './helpers.ts';

const dir = await mkdtemp(join(tmpdir(), 'onlyne-board-'));
const file = join(dir, 'config.json');
const settings = { storage: { directory: 'var' }, server: { port: 0 }, board: { agents: ['alice', 'bob', '刘工'] } };
try {
  for (const path of ['board/board.json', '../plugins/tern-onlyne/board.example.json', 'cluster/gateways/mcp-server.json']) {
    const example = await loadConfig(join(import.meta.dir, '../../../examples', path), {});
    assert.deepEqual(example.board.agents, path.startsWith('cluster/') ? ['omp', 'agy', 'codex'] : []);
    assert.equal(example.server.port, 3996);
  }
  for (const bad of [
    { server: { public_url: 'https://example.org/mcp/agent' } },
    { peers: ['https://user:pw@example.org/onlyne/v3'] },
    { peers: ['http://example.org/onlyne/v3'] },
    ...['send', 'handover', 'list_events', 'describe', 'read'].map(operation => ({
      resources: [{ name: 'im', owner: 'urn:onlyne:gateway:im', id: 'room', operations: [operation] }],
    })),
  ]) {
    await Bun.write(file, JSON.stringify({ ...settings, ...bad }));
    await assert.rejects(loadConfig(file, {}));
  }
  await Bun.write(file, JSON.stringify(settings));
  const actual = await loadConfig(file, {});
  assert.equal(actual.storage_path, join(dir, 'var/.onlyne-board/board.sqlite'));
  await assert.rejects(loadConfig(file, { ONLYNE_BIND: '0.0.0.0' }));
  await assert.rejects(loadConfig(file, { ONLYNE_PORT: '123wrong' }));
  await assert.rejects(startBoardGateway({ ...config('test', 'a'), server: { bind: '0.0.0.0', port: 0 } }));
  const gateway = await startBoardGateway(actual);
  const other = await startBoardGateway(actual, { storage: 'memory' });
  assert.notEqual(other.host.config.node.id, gateway.host.config.node.id);
  await other.close();
  const a = await connect(gateway.url, 'alice');
  const b = await connect(gateway.url, 'bob');
  const c = await connect(gateway.url, '刘工');
  const legacy = new Client({ name: 'legacy', version: '0' }, { versionNegotiation: { mode: 'legacy' } });
  let saved = '';
  try {
    assert.equal((await fetch(gateway.url + '/mcp/nobody')).status, 404);
    assert.equal((await fetch(gateway.url + '/mcp/chat', { headers: { origin: 'https://example.org' } })).status, 403);
    assert.equal((await fetch(gateway.url + '/mcp/chat', { headers: { host: 'example.org' } })).status, 403);
    assert.equal((await fetch(gateway.url + '/mcp/chat?as=alice')).status, 404);
    assert.equal((await fetch(gateway.url + '/mcp/bob')).status, 404);
    assert.deepEqual((await a.client.listTools()).tools.map(t => t.name), ['msg']);
    assert.ok((await a.client.listResourceTemplates()).resourceTemplates.some(t => t.uriTemplate.includes('/posts/{number}')));
    const listed = (await a.client.listResources()).resources.map(row => row.uri);
    assert.deepEqual(listed, [ROOT, ROOT + '/agents', INBOX, ROOT + '/resources']);
    const overview = await read(c.client, ROOT);
    assert.equal(overview.me, '刘工');
    assert.deepEqual(overview.agents, ['alice', 'bob', '刘工']);
    assert.ok(!JSON.stringify(overview).includes('urn:onlyne:'));
    assert.ok(b.events.supported);
    assert.deepEqual((await b.events.list()).events.map(e => e.name), [MENTION_EVENT]);
    const passive = await b.client.listen({ resourceSubscriptions: [INBOX, ACTIVITY] });
    const bystander = await c.client.listen({ resourceSubscriptions: listed });
    const push = await b.events.subscribe({ name: MENTION_EVENT, delivery: 'push' });
    const poll = await b.events.subscribe({ name: MENTION_EVENT, delivery: 'poll' });
    assert.equal(poll.deliveryMode, 'poll');
    const next = push[Symbol.asyncIterator]().next();
    const polled = poll[Symbol.asyncIterator]().next();
    const root = await msg(a.client, { msg: 'Import error', meta: { title: 'Data issue', key: 'a1' } });
    saved = root.topic;
    await until(() => b.updates.includes(ACTIVITY), 'passive notifications');
    assert.equal(c.updates.length, 0);
    assert.ok(!b.updates.includes(INBOX));
    const topicChange = await c.client.listen({ resourceSubscriptions: [root.uri] });
    const post = await msg(a.client, { msg: '@bob can you inspect?', meta: { topic: root.uri, reply_to: 1 } });
    const event = await deadline(next);
    assert.deepEqual((await deadline(polled)).value?.data, event.value?.data);
    await poll.cancel();
    assert.equal(event.value?.data.number, post.number);
    assert.equal(event.value?.data.author, 'alice');
    assert.equal((await read(b.client, event.value!.data.uri as string)).msg, '@bob can you inspect?');
    await until(() => b.updates.includes(INBOX) && c.updates.includes(root.uri), 'targeted notification and topic update');
    assert.deepEqual(c.updates, [root.uri]);
    assert.ok(!c.updates.includes(INBOX));
    assert.deepEqual((await read(c.client, INBOX)).items, []);
    const inbox = await read(b.client, INBOX + '?after=0&limit=1');
    assert.equal(inbox.items.length, 1);
    assert.deepEqual((await read(b.client, inbox.next)).items, []);
    assert.equal((await read(b.client, INBOX)).items.length, 1);
    const claim = await msg(b.client, { delivery_kind: 'claim', meta: { topic: root.topic } });
    assert.equal(claim.number, 3);
    assert.equal((await msg(c.client, { delivery_kind: 'claim', meta: { topic: root.topic } }, true)).code, 'conflict');
    assert.equal((await read(c.client, TOPICS + '?state=claimed&author=alice')).items[0].claimant, 'bob');
    const last = await read(c.client, root.uri + '?limit=1');
    assert.ok(!JSON.stringify(last).includes('alert_count'));
    assert.equal((await read(c.client, last.posts.next)).posts.items[0].number, 2);
    await msg(b.client, { delivery_kind: 'resolve', msg: 'Fixed an encoding mismatch', meta: { topic: root.uri } });
    const invalid = [ROOT + '/neighbors', INBOX + '?agent=bob', ACTIVITY + '?after=-1', ACTIVITY + '?limit=2&limit=3',
      TOPICS + '?limit=0', TOPICS + '?state=mine', TOPICS + '?author=x/y', TOPICS + '/unknown', TOPICS + '/%2e%2e/inbox',
      GLANCE + '?limit=6', GLANCE + '?agent=bob', root.uri + '/posts/0', root.uri + '/posts/1/extra', root.uri + '#foo',
      root.uri + '%2fother', ROOT + '/resources/x/log/1/delete'];
    for (const uri of invalid) await assert.rejects(read(a.client, uri), (e: { code?: number }) => e.code === -32602);
    const spoof = await a.client.callTool({ name: 'msg', arguments: { msg: 'spoof', meta: { author: 'bob' } } });
    assert.equal(spoof.isError, true);
    assert.equal((await read(a.client, ACTIVITY)).cursor, 4);
    await push.cancel();
    await passive.close();
    await bystander.close();
    await topicChange.close();
    const transport = new StreamableHTTPClientTransport(new URL(gateway.endpoints.chat), { requestInit: { headers: { 'Onlyne-Role': 'bob' } } });
    const updates: string[] = [];
    legacy.setNotificationHandler('notifications/resources/updated', n => { updates.push(n.params.uri); });
    await legacy.connect(transport);
    assert.equal(legacy.getProtocolEra(), 'legacy');
    assert.ok(legacy.getServerCapabilities()?.resources?.subscribe);
    assert.ok(transport.sessionId);
    assert.equal((await fetch(gateway.endpoints.chat, { headers: { 'Onlyne-Role': 'alice', 'Mcp-Session-Id': transport.sessionId } })).status, 404);
    await legacy.subscribeResource({ uri: TOPICS });
    assert.equal((await read(legacy, root.uri)).topic.state, 'resolved');
    await msg(legacy, { msg: 'Another question' });
    await until(() => updates.includes(TOPICS), 'legacy SSE update');
    assert.deepEqual(updates, [TOPICS]);
    await legacy.unsubscribeResource({ uri: TOPICS });
    await transport.terminateSession();
    const list = await read(a.client, TOPICS + '?limit=1');
    assert.equal((await read(a.client, list.next)).items[0].id, root.topic);
    console.log('ok - MCP 2026-07-28, targeted push and poll, resource updates, one tool, URI routing, loopback boundary and legacy subscriptions');
  } finally {
    await Promise.all([a.client.close(), b.client.close(), c.client.close(), legacy.close()]);
    await gateway.close();
  }
  const restarted = await startBoardGateway(actual);
  try {
    assert.equal(restarted.host.config.node.id, gateway.host.config.node.id);
    const db = restarted.host.board.read;
    assert.equal((await db.topic(saved)).topic.state, 'resolved');
    assert.equal((await db.activity({ agent: 'bob', after: 0 })).items[0]?.cursor, 2);
    assert.equal((await restarted.host.board.msg('alice', { msg: 'Import error', meta: { title: 'Data issue', key: 'a1' } })).topic, saved);
    assert.equal((await db.activity()).cursor, 5);
    console.log('ok - SQLite restart preserves activity, deduplication and private cursors');
  } finally { await restarted.close(); }
} finally { await rm(dir, { recursive: true, force: true }); }
