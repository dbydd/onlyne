import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { INBOX, MENTION_EVENT, ROOT, startBoardGateway } from '../src/index.ts';
import { config, deadline, msg, read, until, viewer } from './helpers.ts';

const dir = await mkdtemp(join(tmpdir(), 'onlyne-stdio-'));
const file = join(dir, 'board.json');
const env = { HOME: dir, ONLYNE_MCP_TOKEN: 'stdio-test' };
const gateway = await startBoardGateway(config('urn:onlyne:gateway:stdin', 'writer', 'reader'), { storage: 'memory', mcpToken: env.ONLYNE_MCP_TOKEN });
const { board, server } = gateway.host.config;
await Bun.write(file, JSON.stringify({ board, server, storage: { directory: '.' } }));
const reader = viewer(), writer = viewer();
const legacy = new Client({ name: 'legacy-stdio', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
try {
  for (const [agent, v] of [['reader', reader], ['writer', writer]] as const) {
    const stdio = new StdioClientTransport({ command: process.execPath,
      args: [join(import.meta.dir, '../dist/main.js'), 'stdio', file, agent], cwd: dir, env });
    await deadline(v.client.connect(stdio));
    assert.equal(v.client.getNegotiatedProtocolVersion(), '2026-07-28');
    assert.equal((await read(v.client, ROOT)).me, agent);
  }
  const sub = await reader.client.listen({ resourceSubscriptions: [INBOX] });
  const push = await reader.events.subscribe({ name: MENTION_EVENT, delivery: 'push' });
  const incoming = push[Symbol.asyncIterator]().next();
  const first = await msg(writer.client, { msg: 'Question for @reader' });
  assert.equal((await deadline(incoming)).value?.data.topic, first.topic);
  await until(() => reader.updates.includes(INBOX), 'stdio subscription');
  assert.equal((await read(reader.client, first.uri)).posts.items[0].author, 'writer');
  await deadline(push.cancel());
  await deadline(sub.close());
  const answer = await msg(reader.client, { msg: 'Reproduced on Linux', meta: { topic: first.topic } });
  assert.equal((await read(writer.client, answer.uri)).posts.items.at(-1).author, 'reader');
  assert.equal(await Bun.file(join(dir, '.onlyne-board', 'board.sqlite')).exists(), false);
  const legacyUpdates: string[] = [];
  legacy.setNotificationHandler('notifications/resources/updated', update => { legacyUpdates.push(update.params.uri); });
  await deadline(legacy.connect(new StdioClientTransport({ command: process.execPath,
    args: [join(import.meta.dir, '../dist/main.js'), 'stdio', file, 'reader'], cwd: dir, env })));
  await legacy.subscribeResource({ uri: INBOX });
  await msg(writer.client, { msg: 'A second question for @reader' });
  await until(() => legacyUpdates.includes(INBOX), 'legacy stdio notification');
  assert.equal((await read(legacy, INBOX)).items.length, 2);
  await legacy.unsubscribeResource({ uri: INBOX });
  console.log('ok - two independent stdio clients, one gateway, modern event delivery, cancellation and live reads');
} finally {
  await Promise.all([reader.client.close(), writer.client.close(), legacy.close()]);
  await gateway.close();
  await rm(dir, { recursive: true, force: true });
}
