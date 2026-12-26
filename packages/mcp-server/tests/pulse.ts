/** Optional integration with the user's Pulse installations. No dependencies on either in the daemon. */
import assert from 'node:assert/strict';
import { cp, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { INBOX, ROOT } from '../src/index.ts';
import { cleanupDaemons, serve } from './daemon.ts';
import { connect, deadline, msg, read, until } from './helpers.ts';

const [, , codexDirectory, agyDirectory] = process.argv;
assert.ok(codexDirectory && agyDirectory, 'Usage: bun tests/pulse.ts <codex-pulse plugin directory> <agy-mcp-pulse repository>');
// Resolve a version manager shim before switching HOME.
const node = Bun.spawnSync(['node', '-p', 'process.execPath']).stdout.toString().trim();
assert.ok(node, 'A Node.js runtime with node:sqlite is required.');
const home = await realpath(await mkdtemp(join(tmpdir(), 'onlyne-pulse-')));
const plugin = join(home, 'codex-pulse');
const db = join(home, '.mcp-pulse');
const config = join(db, 'sources.json');
const env = { HOME: home, MCP_PULSE_DATA_DIR: db, MCP_PULSE_HTTP_PORT: '0' };
const clients: Client[] = [];
const topic = 'upstream.onlyne-codex.resource.updated';
const inboxUri = INBOX + '?role=codex';
const thread = 'test-receiver';

async function pluginClient(file: string) {
  const client = new Client({ name: 'isolated-pulse-test', version: '1' }, { versionNegotiation: { mode: 'legacy' } });
  clients.push(client);
  await deadline(client.connect(new StdioClientTransport({ command: node, args: [file], cwd: home, env })));
  return async (name: string, args: Record<string, unknown> = {}, threadId = thread) => {
    const result = await deadline(client.callTool({ name, arguments: args, _meta: { threadId } }));
    assert.ok(!result.isError && result.structuredContent, JSON.stringify(result.content));
    return result.structuredContent as Record<string, unknown>;
  };
}
async function hook(threadId: string) {
  const child = Bun.spawn([node, join(plugin, 'hooks/notify.mjs')], { cwd: home, env: { ...env, PATH: process.env.PATH },
    stdin: new Blob([JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: threadId })]), stdout: 'pipe', stderr: 'pipe' });
  assert.equal(await deadline(child.exited), 0, await new Response(child.stderr).text());
  return new Response(child.stdout).json();
}
try {
  // Override even an installation with a custom dataDir. Never touch a live thread or Pulse queue.
  for (const file of ['server.mjs', 'identity.mjs', 'hooks', 'vendor']) {
    await cp(resolve(codexDirectory, file), join(plugin, file), { recursive: true, dereference: true });
  }
  await Bun.write(join(plugin, 'settings.json'), JSON.stringify({ dataDir: db }));
  const daemon = await serve(home);
  await Bun.write(config, JSON.stringify({ mcpServers: { 'onlyne-codex': { serverUrl: daemon.url + '/mcp/chat' } } }));
  const { client } = await connect(daemon.url);
  clients.push(client);
  await msg(client, { msg: 'CSV import fails on the third row', meta: { role: 'codex' } });
  const pulse = await pluginClient(join(plugin, 'server.mjs'));
  const observer = await pluginClient(resolve(agyDirectory, 'dist/server.mjs'));
  const status = await pulse('pulse_status');
  assert.equal(status.dataDir, db);
  assert.equal(status.sessionId, 'codex:' + thread);
  await pulse('pulse_subscribe', { topicPattern: topic, sourceFilter: 'upstream:onlyne-codex', coalesce: true });
  const info = await observer('pulse_upstream_connect', { name: 'onlyne-codex', autoConnect: true });
  assert.equal((info.upstream as { capabilities: { resourceSubscribe: boolean } }).capabilities.resourceSubscribe, true);
  await observer('pulse_resource_watch', { upstream: 'onlyne-codex', uri: inboxUri, mode: 'subscribe' });
  // A fresh observer must restore its upstream and native watch from the shared directory.
  await clients.pop()!.close();
  await pluginClient(resolve(agyDirectory, 'dist/server.mjs'));
  // Independent roles share one HTTP client, as they can in a multi-thread host.
  assert.equal((await read(client, ROOT + '?role=codex')).inbox, inboxUri);
  const first = await msg(client, { msg: 'Quiet update for @agy', meta: { role: 'omp' } });
  assert.equal((await pulse('pulse_status')).pending, 0);
  const request = await msg(client, { msg: '@codex inspect sample 238', meta: { role: 'omp', topic: first.topic } });
  await until(async () => (await pulse('pulse_status')).pending === 1, 'Onlyne → AGY observer → Codex Pulse');
  const notice = await hook(thread);
  assert.match(JSON.stringify(notice), /Codex Pulse/);
  assert.doesNotMatch(JSON.stringify(notice), /sample 238|onlyne:/);
  assert.deepEqual(await hook('different-thread'), {});
  const incoming = await pulse('pulse_wait_event', { topicPattern: topic, timeoutSeconds: 3 });
  const deliveries = incoming.deliveries as { topic: string; payload: { uri: string } }[];
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0]?.topic, topic);
  assert.equal(deliveries[0]?.payload.uri, inboxUri);
  assert.doesNotMatch(JSON.stringify(deliveries), /sample 238/);
  assert.deepEqual(await hook(thread), {});
  const inbox = await read(client, deliveries[0]!.payload.uri);
  assert.equal(inbox.items.length, 1);
  assert.equal(inbox.items[0].number, request.number);
  assert.equal((await read(client, inbox.items[0].uri)).msg, '@codex inspect sample 238');
  await msg(client, { msg: 'Found the offset in the source.', meta: { role: 'codex', topic: request.topic } });
  assert.equal((await read(client, first.uri)).posts.items.at(-1).author, 'codex');
  await Promise.all(clients.splice(0).map(client => client.close()));
  await daemon.close();
  console.log('ok - isolated Onlyne daemon → native MCP subscription → AGY Pulse → Codex Pulse hook and targeted queue → board reply');
} finally {
  await Promise.allSettled(clients.map(client => client.close()));
  await cleanupDaemons();
  await rm(home, { recursive: true, force: true });
}
