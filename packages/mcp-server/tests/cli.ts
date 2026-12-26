/** Exercise the same endpoints and process lifecycle as a terminal and Tern. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { INBOX, MENTION_EVENT, ROOT, USER_PATH, USER_ROOT } from '../src/index.ts';
import { cleanupDaemons, serve } from './daemon.ts';
import { connect, deadline, msg, read, until } from './helpers.ts';

const home = await mkdtemp(join(tmpdir(), 'onlyne-serve-'));
const id = (name: string) => 'urn:onlyne:gateway:' + name;
const environment = { ONLYNE_MCP_TOKEN: 'chat-test', ONLYNE_USER_TOKEN: 'user-test', ONLYNE_GATEWAY_TOKEN: 'peer-test' };
function launch(name: string) {
  return serve(home, join(home, name + '.json'), { node: { id: id(name) }, server: { port: 0 },
    storage: { directory: name }, board: { agents: [name] } }, environment);
}
async function admin(url: string) {
  const { client } = await connect(url, undefined, environment.ONLYNE_USER_TOKEN, USER_PATH);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['manage']);
  assert.equal((await read(client, USER_ROOT)).auth.gateway, true);
  await assert.rejects(read(client, ROOT));
  const manage = async (args: Record<string, unknown>) => {
    const result = await client.callTool({ name: 'manage', arguments: args });
    assert.ok(!result.isError && result.structuredContent, JSON.stringify(result.content));
    return result.structuredContent;
  };
  return { client, manage };
}
try {
  const local = await serve(home);
  assert.deepEqual(local.mcp, { chat: local.url + '/mcp/chat', gateway: local.url + '/mcp/gateway', user: local.url + '/mcp/user' });
  assert.equal(local.fingerprint, undefined);
  const { client, updates, events } = await connect(local.url);
  const inbox = INBOX + '?role=review';
  const team = await read(client, ROOT);
  assert.equal(team.me, null);
  assert.deepEqual(team.agents, []);
  const panel = await connect(local.url, undefined, undefined, USER_PATH);
  assert.deepEqual((await read(panel.client, USER_ROOT)).roles, []);
  assert.equal((await read(client, ROOT + '?role=reader')).me, 'reader');
  assert.deepEqual((await read(client, ROOT)).local, []);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name), ['msg']);
  await assert.rejects(read(client, USER_ROOT));
  await assert.rejects(read(client, INBOX));
  assert.equal((await msg(client, { msg: 'Unsigned' }, true)).code, 'invalid_request');
  const seed = await msg(client, { msg: 'Inspect CSV', meta: { role: 'reader', alias: 'review' } });
  assert.deepEqual((await read(panel.client, USER_ROOT)).roles, ['reader']);
  await panel.client.close();
  const sub = await client.listen({ resourceSubscriptions: [inbox, INBOX + '?role=writer'] });
  const push = await events.subscribe({ name: MENTION_EVENT, arguments: { role: 'reader' }, delivery: 'push' });
  const incoming = push[Symbol.asyncIterator]().next();
  await msg(client, { msg: 'Question for @unregistered', meta: { role: 'writer' } });
  await msg(client, { msg: '@review check row 3', meta: { role: 'writer', topic: seed.topic } });
  assert.equal((await deadline(incoming)).value?.data.role, 'reader');
  await until(() => updates.includes(inbox), 'shared session inbox');
  assert.deepEqual(updates, [inbox]);
  assert.equal((await read(client, inbox)).items[0].topic, seed.topic);
  assert.equal((await read(client, INBOX + '?role=writer')).items.length, 0);
  assert.equal((await msg(client, { delivery_kind: 'claim', meta: { role: 'review', topic: seed.topic } })).role, 'reader');
  assert.equal((await msg(client, { delivery_kind: 'claim', meta: { role: 'writer', topic: seed.topic } }, true)).code, 'conflict');
  assert.deepEqual((await read(client, seed.uri)).posts.items.map((p: { author: string }) => p.author), ['reader', 'writer', 'reader']);
  await push.cancel();
  await sub.close();
  await client.close();
  await local.close();
  const again = await serve(home);
  const reader = await connect(again.url);
  assert.equal((await read(reader.client, ROOT + '?role=review')).me, 'reader');
  assert.equal((await read(reader.client, inbox)).items[0].topic, seed.topic);
  assert.equal(await Bun.file(join(home, '.local/share/onlyne/.onlyne-board/board.sqlite')).exists(), true);
  assert.deepEqual((await read(reader.client, ROOT)).agents, ['reader', 'writer']);
  const explicit = await connect(again.url, '联络员');
  assert.equal((await read(explicit.client, ROOT)).me, '联络员');
  assert.deepEqual((await read(reader.client, ROOT)).agents, ['reader', 'writer', '联络员']);
  await explicit.client.close();
  await reader.client.close();
  await again.close();
  console.log('ok - one shared MCP connection, per-request roles, aliases, subscriptions, claims and restart');
  const east = await launch('east');
  const west = await launch('west');
  for (const method of ['POST', 'GET', 'DELETE']) {
    assert.equal((await fetch(east.mcp.chat, { method })).status, 401);
    assert.equal((await fetch(east.mcp.user, { method, headers: { Authorization: 'Bearer chat-test' } })).status, 401);
    assert.equal((await fetch(east.mcp.gateway, { method, headers: { Authorization: 'Bearer user-test' } })).status, 401);
  }
  const writer = await connect(east.url, 'east', environment.ONLYNE_MCP_TOKEN);
  const other = await connect(west.url, 'west', environment.ONLYNE_MCP_TOKEN);
  const a = await admin(east.url), b = await admin(west.url);
  try {
    const first = await msg(writer.client, { msg: 'Check CSV input' });
    await a.manage({ action: 'link', node: id('west'), url: west.mcp.gateway });
    await b.manage({ action: 'link', node: id('east'), url: east.mcp.gateway });
    await a.manage({ action: 'sync' });
    await b.manage({ action: 'sync' });
    assert.equal((await read(other.client, first.uri)).topic.author, 'east');
    await msg(writer.client, { msg: 'Sample attached @west', meta: { topic: first.topic } });
    await until(async () => (await read(other.client, INBOX + '?after=0')).items.length === 1, 'immediate journal hint');
    const reply = await msg(other.client, { msg: 'Bad column on line 3', meta: { topic: first.uri } });
    assert.equal((await read(writer.client, reply.uri)).posts.items.at(-1).author, 'west');
    await b.manage({ action: 'pause', node: id('east') });
    await msg(writer.client, { msg: 'A local-only change', meta: { topic: first.topic } });
    await b.manage({ action: 'resume', node: id('east') });
    await b.manage({ action: 'sync' });
    assert.equal((await read(other.client, first.uri)).topic.posts, 4);
    const audit = await msg(other.client, { msg: 'Checked all rows', meta: { topic: first.uri, role: '审阅', alias: 'qa' } });
    assert.equal(audit.number, 5);
    await a.manage({ action: 'sync' });
    assert.equal((await read(writer.client, ROOT)).aliases.qa, '审阅');
    await msg(writer.client, { msg: '@qa please confirm', meta: { topic: first.uri } });
    await until(async () => (await read(other.client, INBOX + '?role=qa')).items[0]?.number === 6, 'learned nickname');
    assert.equal((await msg(writer.client, { msg: 'wrong gateway', meta: { role: 'qa' } }, true)).code, 'forbidden');
    for (const token of Object.values(environment)) assert.ok(!east.log.join('').includes(token));
    console.log('ok - distinct optional bearer auth, live peer link/pause/resume, catch-up and remote reply via MCP');
  } catch (error) {
    console.error(east.log.slice(-5), west.log.slice(-5));
    throw error;
  } finally {
    await Promise.all([writer.client.close(), other.client.close(), a.client.close(), b.client.close()]);
    await Promise.all([east.close(), west.close()]);
  }
} finally {
  await cleanupDaemons();
  await rm(home, { recursive: true, force: true });
}
