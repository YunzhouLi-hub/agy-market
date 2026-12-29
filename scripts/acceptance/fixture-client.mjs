import { spawn } from 'node:child_process';
import { once } from 'node:events';
import readline from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';

export function startFixtureClient(fixture) {
  const env = { ...process.env, ...fixture.env };
  const child = spawn(fixture.command, fixture.args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const exited = once(child, 'exit');
  const lines = readline.createInterface({ input: child.stdout });
  const waiting = new Map();
  let nextId = 0;
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    const pending = waiting.get(message.id);
    if (!pending) return;
    waiting.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error || message.result?.isError) pending.reject(new Error(JSON.stringify(message) + '\n' + stderr));
    else pending.resolve(message.result);
  });
  child.on('exit', () => {
    for (const pending of waiting.values()) { clearTimeout(pending.timer); pending.reject(new Error('Fixture MCP exited: ' + stderr)); }
    waiting.clear();
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    if (child.exitCode !== null || child.signalCode) return reject(new Error('Fixture MCP exited: ' + stderr));
    const id = ++nextId;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`RPC timeout: ${method}\n${stderr}`)); }, 20000);
    waiting.set(id, { resolve, reject, timer });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  async function close() {
    child.stdin.end();
    if (await Promise.race([exited.then(() => true), delay(3000, false, { ref: false })])) return;
    const entries = (await fs.readFile(path.join(fixture.output, 'trace.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    for (const pid of new Set(entries.filter((entry) => entry.event === 'process-start').map((entry) => entry.pid))) {
      try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await exited;
    throw new Error('Fixture MCP did not stop after stdin closed: ' + stderr);
  }
  return { rpc, close, pid: child.pid, get stderr() { return stderr; } };
}
