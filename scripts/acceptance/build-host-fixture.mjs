#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as esbuild from 'esbuild';
import { createZipBuffer } from '../../packages/plugin/server/tar.mjs';
import { TOOL_DEFINITIONS } from '../../packages/plugin/server/runtime.mjs';
import { validateCatalog } from '../../packages/shared/src/index.mjs';
import { CATALOG_URL, FIXTURE_ID, WRAPPER_NAME, INITIAL_VERSION, TARGET_VERSION, extensionFixture } from './fixture-data.mjs';

const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const pluginSource = path.join(sourceRoot, 'packages', 'plugin');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export function validateHostToolNames(wrapperName = WRAPPER_NAME) {
  const names = TOOL_DEFINITIONS.map(({ name }) => `mcp_${wrapperName}_agy-market_${name}`);
  const invalid = names.filter((name) => !/^[a-zA-Z0-9_-]{1,64}$/.test(name));
  if (invalid.length) throw new Error('Acceptance wrapper produces invalid host MCP tool names (maximum 64 characters): ' + invalid.join(', '));
  if (new Set(names).size !== names.length) throw new Error('Acceptance wrapper produces duplicate host MCP tool names');
  return names;
}
async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}
async function filesIn(root, prefix = '') {
  const files = [];
  for (const entry of await fs.readdir(path.join(root, prefix), { withFileTypes: true })) {
    const name = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) files.push(...await filesIn(root, name));
    else if (entry.isFile()) files.push({ path: name, content: await fs.readFile(path.join(root, name)) });
    else throw new Error('Fixture refuses links or special files: ' + name);
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}
async function copyTree(source, target) {
  await fs.mkdir(target, { recursive: true });
  for (const file of await filesIn(source)) {
    await fs.mkdir(path.dirname(path.join(target, file.path)), { recursive: true });
    await fs.writeFile(path.join(target, file.path), file.content, { flag: 'wx' });
  }
}
async function buildUi(version) {
  const web = path.join(pluginSource, 'web');
  const html = await fs.readFile(path.join(web, 'src', 'index.html'), 'utf8');
  const markers = ['__AGY_MARKET_UI_VERSION__', '<!-- AGY_STYLE_BUNDLE -->', '<!-- AGY_BRIDGE_BUNDLE -->'];
  for (const marker of markers) if (html.split(marker).length !== 2) throw new Error('Missing or repeated UI marker: ' + marker);
  const css = await esbuild.transform(await fs.readFile(path.join(web, 'src', 'styles.css'), 'utf8'), { loader: 'css', minify: true });
  const bundle = await esbuild.build({ entryPoints: [path.join(web, 'src', 'bridge.mjs')], inject: [path.join(web, 'src', 'schema-path.mjs')], bundle: true, write: false, format: 'iife', globalName: 'AgyMarketBridge', platform: 'browser', target: ['es2020'], minify: true });
  const js = bundle.outputFiles[0].text.replace(/<\/script>/gi, '<\\/script>');
  new Function(js);
  const result = html.replace(markers[0], version)
    .replace(markers[1], () => `<style>\n${css.code.replace(/<\/style>/gi, '<\\/style>')}\n</style>`)
    .replace(markers[2], () => `<script>\n${js}\n</script>`);
  if (Buffer.byteLength(result) > 8 * 1024 * 1024) throw new Error('Acceptance UI exceeds production bundle limit');
  return result;
}

export async function buildHostFixture(output, { releasePublicKey, npmPackage = '' } = {}) {
  if (typeof output !== 'string' || !path.isAbsolute(output)) throw new Error('--output must be an absolute directory path');
  const hostToolNames = validateHostToolNames();
  output = path.resolve(output);
  await fs.mkdir(output, { recursive: true });
  const realOutput = await fs.realpath(output);
  if ((await fs.lstat(output)).isSymbolicLink()) throw new Error('Fixture output must not be a symbolic link');
  if ((await fs.readdir(output)).length) throw new Error('Fixture output must be empty; refusing to overwrite existing data');
  output = realOutput;
  await writeJson(path.join(output, 'BUILDING.json'), { kind: 'agy-isolated-host-acceptance-v1', output });
  const home = path.join(output, 'home');
  const runningRoot = path.join(home, '.gemini', 'config', 'plugins', 'agy-market');
  const wrapperRoot = path.join(output, 'wrapper');
  const targetRoot = path.join(output, 'release', 'agy-market');
  const catalog = extensionFixture(1).catalog;
  const validation = validateCatalog(catalog);
  if (!validation.valid) throw new Error('Invalid fixture catalog: ' + validation.errors.join('; '));
  const manifest = JSON.parse(await fs.readFile(path.join(pluginSource, 'plugin.json'), 'utf8'));
  // Fixture versions model an upgrade and must not depend on the release being tested.
  if (!/^\d+\.\d+\.\d+$/.test(manifest.version)) throw new Error('Fixture source must have a valid release version');
  for (const dir of ['server', 'assets', 'skills']) await copyTree(path.join(pluginSource, dir), path.join(runningRoot, dir));
  await copyTree(path.join(sourceRoot, 'packages', 'shared', 'src'), path.join(runningRoot, 'vendor', 'shared', 'src'));
  for (const file of await filesIn(path.join(runningRoot, 'server'))) {
    if (!file.path.endsWith('.mjs')) continue;
    const content = file.content.toString('utf8');
    if (content.includes('../../shared/src/index.mjs')) await fs.writeFile(path.join(runningRoot, 'server', file.path), content.replaceAll('../../shared/src/index.mjs', '../vendor/shared/src/index.mjs'));
  }
  const license = await fs.readFile(path.join(sourceRoot, 'node_modules', 'smol-toml', 'LICENSE'), 'utf8');
  await esbuild.build({ stdin: { contents: "export { parse } from 'smol-toml';", resolveDir: sourceRoot, sourcefile: 'toml-parser.entry.mjs' }, bundle: true, minify: true, platform: 'node', format: 'esm', target: 'node18', banner: { js: `/* Bundled smol-toml.\n${license}\n*/` }, outfile: path.join(runningRoot, 'server', 'vendor', 'toml-parser.mjs') });
  await writeJson(path.join(runningRoot, 'plugin.json'), { ...manifest, version: INITIAL_VERSION });
  const pkg = JSON.parse(await fs.readFile(path.join(pluginSource, 'package.json'), 'utf8'));
  await writeJson(path.join(runningRoot, 'package.json'), { ...pkg, version: INITIAL_VERSION });
  await fs.copyFile(path.join(pluginSource, 'mcp_config.json'), path.join(runningRoot, 'mcp_config.json'));
  await writeJson(path.join(runningRoot, 'vendor', 'registry-data', 'catalog.json'), catalog);
  await fs.mkdir(path.join(runningRoot, 'web', 'dist'), { recursive: true });
  await fs.writeFile(path.join(runningRoot, 'web', 'dist', 'app.html'), await buildUi(INITIAL_VERSION), { flag: 'wx' });
  if (releasePublicKey) {
    const config = { publicKey: releasePublicKey, npmPackage, cdn: '' };
    await fs.writeFile(path.join(runningRoot, 'server', 'release-config.mjs'), 'export const releaseConfig = Object.freeze(' + JSON.stringify(config) + ');\n');
  }
  await copyTree(runningRoot, targetRoot);
  await fs.writeFile(path.join(targetRoot, 'plugin.json'), JSON.stringify({ ...manifest, version: TARGET_VERSION }, null, 2) + '\n');
  await fs.writeFile(path.join(targetRoot, 'package.json'), JSON.stringify({ ...pkg, version: TARGET_VERSION }, null, 2) + '\n');
  await fs.writeFile(path.join(targetRoot, 'web', 'dist', 'app.html'), await buildUi(TARGET_VERSION));
  const targetFiles = await filesIn(targetRoot);
  const archive = createZipBuffer(targetFiles.map((file) => ({ ...file, path: 'agy-market/' + file.path })));
  const archiveName = `agy-market-v${TARGET_VERSION}.zip`;
  await fs.writeFile(path.join(output, 'release', archiveName), archive, { flag: 'wx' });
  await fs.writeFile(path.join(output, 'release', 'sha256sums.txt'), sha256(archive) + '  ' + archiveName + '\n', { flag: 'wx' });
  for (const name of ['preload.mjs', 'fixture-data.mjs']) await fs.copyFile(new URL(name, import.meta.url), path.join(output, name));
  const env = { AGY_MARKET_HOME_OVERRIDE: home, AGY_MARKET_CATALOG_URL: CATALOG_URL, NODE_OPTIONS: '--import ' + pathToFileURL(path.join(output, 'preload.mjs')).href };
  await writeJson(path.join(wrapperRoot, 'plugin.json'), { ...manifest, name: WRAPPER_NAME, displayName: 'AGY Market 隔离宿主验收', description: 'Isolated acceptance wrapper. Uses a deterministic offline transport and a separate home.', version: INITIAL_VERSION, suggestedPrompts: ['打开隔离验收市场'] });
  await copyTree(path.join(pluginSource, 'assets'), path.join(wrapperRoot, 'assets'));
  await writeJson(path.join(wrapperRoot, 'mcp_config.json'), { mcpServers: { 'agy-market': { command: process.execPath, args: [path.join(runningRoot, 'server', 'index.mjs')], env } } });
  await writeJson(path.join(home, '.agy-market', 'settings.json'), { routeOrder: ['direct'], proxyPrefix: '', mirrors: [], githubToken: '', autoCheckUpdates: false, autoInstallMarketUpdates: false, catalogUrl: CATALOG_URL });
  await writeJson(path.join(output, 'control.json'), { extensionVersion: 1 });
  const descriptor = { kind: 'agy-isolated-host-acceptance-v1', output, home, runningRoot, wrapperRoot, wrapperName: WRAPPER_NAME,
    sourceVersion: manifest.version, initialVersion: INITIAL_VERSION, targetVersion: TARGET_VERSION, fixtureId: FIXTURE_ID, hostToolNames,
    sourceCommit: execFileSync('git', ['-c', 'safe.directory=' + path.resolve(sourceRoot).replaceAll('\\', '/'), 'rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8', windowsHide: true }).trim(),
    sourceIsWorktreeSnapshot: true, releaseSha256: sha256(archive), command: process.execPath, args: [path.join(runningRoot, 'server', 'index.mjs')], env,
    initialInventory: (await filesIn(runningRoot)).map((file) => ({ path: file.path, sha256: sha256(file.content) })),
    targetInventory: targetFiles.map((file) => ({ path: file.path, sha256: sha256(file.content) })) };
  await writeJson(path.join(output, 'fixture.json'), descriptor);
  await fs.writeFile(path.join(output, 'trace.jsonl'), '', { flag: 'wx', mode: 0o600 });
  await fs.writeFile(path.join(output, 'READY.sha256'), sha256(await fs.readFile(path.join(output, 'fixture.json'))) + '\n', { flag: 'wx' });
  await fs.unlink(path.join(output, 'BUILDING.json'));
  return descriptor;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length !== 4 || process.argv[2] !== '--output') throw new Error('Usage: node scripts/acceptance/build-host-fixture.mjs --output <absolute-new-empty-directory>');
  const result = await buildHostFixture(process.argv[3]);
  console.log(JSON.stringify({ output: result.output, wrapperRoot: result.wrapperRoot, runningRoot: result.runningRoot, control: path.join(result.output, 'control.json'), descriptor: path.join(result.output, 'fixture.json'), releaseSha256: result.releaseSha256 }, null, 2));
}
