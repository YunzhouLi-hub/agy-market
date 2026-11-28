import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const TEST_DIRS = [
  path.join(rootDir, 'packages', 'shared', 'test'),
  path.join(rootDir, 'packages', 'registry', 'test'),
  path.join(rootDir, 'packages', 'plugin', 'test')
];

const files = [];
for (const dir of TEST_DIRS) {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      files.push(path.join(dir, entry.name));
    }
  }
}

files.sort();
if (files.length === 0) {
  console.error('[run-tests] No *.test.mjs files found.');
  process.exit(1);
}

const child = spawn(process.execPath, ['--test', ...files], {
  cwd: rootDir,
  stdio: 'inherit'
});

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
