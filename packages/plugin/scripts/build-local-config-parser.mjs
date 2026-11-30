import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const vendor = fileURLToPath(new URL('../server/vendor/', import.meta.url));
const license = await fs.readFile(path.join(root, 'node_modules', 'smol-toml', 'LICENSE'), 'utf8');
await fs.mkdir(vendor, { recursive: true });
await build({
  stdin: {
    contents: "export { parse } from 'smol-toml';",
    resolveDir: root,
    sourcefile: 'toml-parser.entry.mjs'
  },
  bundle: true,
  minify: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  banner: { js: `/* Bundled smol-toml.\n${license}\n*/` },
  outfile: path.join(vendor, 'toml-parser.mjs')
});
