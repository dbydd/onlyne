import assert from 'node:assert/strict';
import { join } from 'node:path';
import { deadline } from './helpers.ts';

const live = new Set<ReturnType<typeof Bun.spawn>>();
export async function cleanupDaemons() {
  for (const child of live) { child.kill('SIGKILL'); await child.exited; }
  live.clear();
}
export async function serve(home: string, file?: string, data?: object, env: Record<string, string> = {}) {
  if (file && data) await Bun.write(file, JSON.stringify(data));
  const child = Bun.spawn([process.execPath, join(import.meta.dir, '../dist/main.js'), 'serve', ...file ? [file] : []], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH, ...file ? {} : { ONLYNE_PORT: '0' }, ...env },
    stdin: 'ignore', stdout: 'ignore', stderr: 'pipe',
  });
  live.add(child);
  const log: string[] = [];
  const ready = new Promise<{ fingerprint?: string; url: string; mcp: { chat: string; user: string; gateway: string } }>((resolve, reject) => {
    async function consume() {
      let buffer = '';
      const decoder = new TextDecoder();
      const stderr = child.stderr.getReader();
      for (;;) {
        const chunk = await stderr.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          log.push(line);
          if (line.startsWith('{') && line.includes('onlyne.board.listening')) resolve(JSON.parse(line));
        }
      }
      reject(Error('Gateway exited before startup ' + log.join('\n')));
    }
    void consume().catch(reject);
  });
  return { ...await deadline(ready), log, async close() {
    child.kill('SIGTERM');
    assert.equal(await deadline(child.exited), 0);
    live.delete(child);
  } };
}
