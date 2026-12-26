import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GLANCE, INBOX, MENTION_EVENT, startBoardGateway } from '../src/index.ts';
import { config, connect, deadline, msg, read, until } from './helpers.ts';

const dir = await mkdtemp(join(tmpdir(), 'onlyne-glance-'));
const settings = { ...config('urn:onlyne:gateway:glance', 'writer', 'reader', 'away'), storage_path: join(dir, 'board.sqlite') };
const gateway = await startBoardGateway(settings);
const reader = await connect(gateway.url, 'reader');
const writer = await connect(gateway.url, 'writer');
const away = await connect(gateway.url, 'away');
let latest = '';
try {
  const listed = (await reader.client.listResources()).resources.map(r => r.uri);
  const sub = await reader.client.listen({ resourceSubscriptions: listed });
  const topics = [];
  for (let i = 1; i <= 7; i++) topics.push(await msg(writer.client, { msg: 'body ' + i, meta: { title: 'Title ' + i } }));
  const last = topics.at(-1)!;
  await msg(writer.client, { msg: 'extra', meta: { topic: last.uri } });
  const pending = (await read(reader.client, GLANCE)).items;
  assert.equal(pending.length, 5);
  assert.deepEqual(pending[0], { uri: last.uri, author: 'writer', title: 'Title 7', count: 2 });
  assert.equal((await read(writer.client, GLANCE)).items.length, 0);
  assert.equal(reader.updates.length, 0);
  await read(reader.client, last.uri + '/posts/1');
  assert.equal((await read(reader.client, GLANCE + '?limit=1')).items[0].count, 2);
  await read(reader.client, last.uri);
  const [first, second] = await Promise.all([msg(reader.client, { msg: 'One' }), msg(reader.client, { msg: 'Two' })]);
  const withHints = [first, second].filter(result => result.glance);
  assert.equal(withHints.length, 1);
  assert.deepEqual(withHints[0].glance.map((r: { title: string }) => r.title), ['Title 6', 'Title 5', 'Title 4', 'Title 3', 'Title 2']);
  assert.equal((await msg(reader.client, { msg: 'Three' })).glance, undefined);
  assert.equal((await read(reader.client, GLANCE)).items.length, 5);
  const push = await reader.events.subscribe({ name: MENTION_EVENT, delivery: 'push' });
  const incoming = push[Symbol.asyncIterator]().next();
  await msg(writer.client, { msg: 'Updated', meta: { topic: last.topic } });
  const alert = await msg(writer.client, { msg: 'Check this @reader @away' });
  const event = (await deadline(incoming)).value!;
  assert.deepEqual(event.data.glance, [{ uri: last.uri, title: 'Title 7', count: 1, author: 'writer' }]);
  await until(() => reader.updates.length > 0, 'alert');
  assert.deepEqual(reader.updates, [INBOX]);
  assert.equal((await read(reader.client, INBOX)).glance, undefined);
  assert.equal((await msg(reader.client, { msg: 'On Linux only', meta: { topic: alert.uri } })).glance, undefined);
  const catchup = await read(away.client, INBOX);
  assert.equal(catchup.glance.length, 5);
  assert.equal((await read(away.client, INBOX)).glance, undefined);
  await push.cancel();
  await sub.close();
  latest = (await msg(writer.client, { msg: 'Saved during a restart' })).uri;
  await msg(writer.client, { msg: 'Question for @reader' });
  console.log('ok - quiet auto-subscription, five grouped hints, read fences, concurrent calls and push/inbox deduplication');
} finally {
  await Promise.all([reader.client.close(), writer.client.close(), away.client.close()]);
  await gateway.close();
}
const restart = await startBoardGateway(settings);
const reader2 = await connect(restart.url, 'reader');
try {
  const reply = await msg(reader2.client, { msg: 'Available again' });
  assert.deepEqual(reply.glance.map((row: { uri: string }) => row.uri), [latest]);
  assert.equal((await msg(reader2.client, { msg: 'Another finding' })).glance, undefined);
  console.log('ok - a missed push preserves hints and the noticed cursor survives a gateway restart');
} finally {
  await reader2.client.close();
  await restart.close();
  await rm(dir, { recursive: true, force: true });
}
