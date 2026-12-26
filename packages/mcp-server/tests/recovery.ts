/** Interrupt each side of the handoff from a committed board post to the v3 outbox. */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SendRequest, Transport } from '@onlyne/lib';
import { createOnlyneHost } from '../src/index.ts';
import { config } from './helpers.ts';

const dir = await mkdtemp(join(tmpdir(), 'onlyne-recovery-'));
try {
  for (const interruption of ['before', 'after']) {
    const source = 'urn:onlyne:gateway:source';
    const settings = config('urn:onlyne:gateway:board', 'helper');
    settings.storage_path = join(dir, interruption + '.sqlite');
    settings.board.sources = [{ node: source, name: 'room', notify: ['helper'], allow_send: true }];
    const thread = { owner: source, id: 'inbound' };
    const calls: SendRequest[] = [];
    const transport: Transport = {
      async request<T>(_target: string, _method: string, _path: string, body?: unknown): Promise<T> {
        const request = body as SendRequest;
        calls.push(request);
        return { message_ref: { sender: request.message.sender, id: request.message.id }, receipt_id: 'posted',
          guarantee: 'durable', thread_ref: thread, seq: '2', plan: request.plan } as T;
      },
    };
    const start = () => createOnlyneHost(settings, { transport });
    const first = await start();
    let reservedId = '';
    let topic = '';
    const reply = { delivery_kind: 'send', msg: '    A quoted answer.\n', meta: { topic, reply_to: 1, key: 'once' } };
    try {
      await first.board.ingest({ thread_ref: thread, authenticated_author: source, seq: '1', at: new Date().toISOString(),
        reply_authority: source, message: { sender: source, id: 'in', delivery_kind: 'notify', msg: 'Question' } });
      topic = reply.meta.topic = (await first.board.read.topics()).items[0]!.id;
      const send = first.node.client.send.bind(first.node.client);
      first.node.client.send = async (...args) => {
        reservedId = args[1].id;
        if (interruption === 'after') await send(...args);
        throw Error('Simulated interruption ' + interruption + ' the outbox write');
      };
      assert.equal((await first.board.msg('helper', reply)).delivery, 'pending');
      assert.equal(calls.length, interruption === 'after' ? 1 : 0);
    } finally { await first.stop(); }
    const second = await start();
    try {
      await Promise.all([second.board.maintain(), second.board.maintain()]);
      await second.board.maintain();
      assert.equal((await second.board.msg('helper', reply)).delivery, 'accepted');
      assert.equal((await second.board.read.topic(topic)).topic.posts, 2);
      assert.equal((await second.board.read.activity({ agent: 'helper' })).items.length, 1);
      assert.ok(reservedId);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.message.id, reservedId);
      assert.equal(calls[0]!.message.msg, reply.msg);
      assert.deepEqual(calls[0]!.message.meta?.in_reply_to, { sender: source, id: 'in' });
    } finally { await second.stop(); }
  }
  console.log('ok - SQLite recovery before and after outbox admission preserves quote, content and a single send');
} finally { await rm(dir, { recursive: true, force: true }); }
