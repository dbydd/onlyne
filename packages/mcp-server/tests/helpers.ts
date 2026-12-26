import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { EventsClientExtension } from '@modelcontextprotocol/client/ext/events';
import { CHAT_PATH, type McpServerConfig } from '../src/index.ts';

export function config(id: string, ...agents: string[]): McpServerConfig {
  return { node: { id }, server: { bind: '127.0.0.1', port: 0 }, storage_path: '', board: { agents } };
}
export async function until(test: () => boolean | Promise<boolean>, label: string) {
  const end = Date.now() + 5000;
  while (!await test()) {
    assert.ok(Date.now() < end, 'Timed out waiting for ' + label);
    await Bun.sleep(15);
  }
}
export async function deadline<T>(result: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(Error('Operation timed out')), 6000); });
  try { return await Promise.race([result, timeout]); } finally { clearTimeout(timer!); }
}
export function viewer() {
  const events = new EventsClientExtension();
  const client = new Client({ name: 'onlyne-test', version: '0' }, { versionNegotiation: { mode: 'auto' }, extensions: [events] });
  const updates: string[] = [];
  client.setNotificationHandler('notifications/resources/updated', n => { updates.push(n.params.uri); });
  client.setNotificationHandler('notifications/resources/list_changed', () => { updates.push('list'); });
  return { client, events, updates };
}
export async function connect(url: string, alias?: string, token?: string, path = CHAT_PATH) {
  const v = viewer();
  await deadline(v.client.connect(new StreamableHTTPClientTransport(new URL(url + path), { requestInit: { headers: {
    ...(alias ? { 'Onlyne-Role': encodeURIComponent(alias) } : {}), ...(token ? { Authorization: 'Bearer ' + token } : {}),
  } } })));
  assert.equal(v.client.getNegotiatedProtocolVersion(), '2026-07-28');
  return v;
}
export async function read(client: Client, uri: string) {
  const [content] = (await client.readResource({ uri })).contents;
  assert.ok(content && 'text' in content && typeof content.text === 'string');
  return JSON.parse(content.text);
}
export async function msg(client: Client, args: Record<string, unknown>, expectError = false) {
  const result = await client.callTool({ name: 'msg', arguments: args });
  const content = result.content[0];
  assert.ok(content && content.type === 'text');
  assert.equal(!!result.isError, expectError, content.text);
  return JSON.parse(content.text);
}
