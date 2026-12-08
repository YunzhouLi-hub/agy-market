import fs from 'node:fs/promises';
import path from 'node:path';
import { readAntigravityPluginManifest } from '../../plugin/server/plugin-manifest.mjs';
import { buildActivationGuide } from '../../plugin/server/agy-bridge.mjs';

// Inspection only: never import package code, run commands, hooks or a host CLI.
export async function inspectCompatibility(directory, { type, sourceManifest, sourceData = {} }) {
  const evidence = { version: 1, method: 'static-install', host: 'antigravity', hostLoad: 'unconfirmed',
    sourceManifest, installedManifest: '', capabilities: [], limitations: ['Host loading and runtime behavior have not been observed'] };
  const unresolved = [];
  const read = async (relative) => {
    try { return await fs.readFile(path.join(directory, relative), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  };
  const add = (kind, relative) => {
    if (evidence.capabilities.length >= 64) { unresolved.push('Static evidence exceeds the 64-entry review limit'); return; }
    evidence.capabilities.push({ kind, path: relative });
  };
  const guide = await buildActivationGuide(type, path.basename(directory), directory, {
    validateWithAgyCli: async () => ({ ran: false, valid: null, output: '' })
  });
  unresolved.push(...guide.packageValidation.issues.map((issue) => issue.message));
  if (type === 'plugin') {
    const parsed = await readAntigravityPluginManifest(directory);
    evidence.installedManifest = parsed?.relativePath || '';
    if (!parsed?.manifest.name || typeof parsed.manifest.name !== 'string') unresolved.push('Installed native manifest has no valid name');
    // The converter only maps metadata plus Gemini's mcpServers. Other declarations
    // cannot acquire compatibility merely because a conventional entry also exists.
    const metadataFields = new Set(['$schema', 'name', 'displayName', 'display_name', 'version', 'description',
      'author', 'license', 'homepage', 'repository', 'keywords', 'tags', 'category', 'convertedFrom']);
    if (sourceManifest === 'gemini-extension.json') metadataFields.add('mcpServers');
    for (const field of Object.keys(sourceData)) {
      if (!metadataFields.has(field)) unresolved.push(`Unsupported host declaration: ${field}`);
    }
  } else evidence.installedManifest = type === 'skill' ? 'SKILL.md' : type === 'sidecar' ? 'sidecar.json' : 'mcp_config.json';

  const skill = await read('SKILL.md');
  if (skill !== null && /^---\r?\n[\s\S]*?\bname:\s*\S[\s\S]*?\r?\n---/.test(skill) && /\bdescription:\s*\S/.test(skill)) add('skill', 'SKILL.md');
  if (type === 'plugin') {
    for (const folder of ['skills', 'commands', 'agents']) {
      let entries;
      try { entries = await fs.readdir(path.join(directory, folder), { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        const relative = `${folder}/${entry.name}${folder === 'skills' && entry.isDirectory() ? '/SKILL.md' : ''}`;
        if (folder === 'skills' ? !entry.isDirectory() : !entry.isFile() || !entry.name.endsWith('.md')) continue;
        const text = await read(relative);
        if (!text?.trim()) { unresolved.push(`Empty or missing host entry: ${relative}`); continue; }
        if (folder === 'skills' && (!/^---\r?\n/.test(text) || !/\bname:\s*\S/.test(text) || !/\bdescription:\s*\S/.test(text))) {
          unresolved.push(`Invalid skill entry: ${relative}`); continue;
        }
        add(folder === 'skills' ? 'skill' : folder === 'commands' ? 'command' : 'agent', relative);
      }
    }
  }
  const inspectCommand = async (config, relative, kind) => {
    if (!config || typeof config !== 'object') { unresolved.push(`Invalid ${kind} configuration`); return; }
    if (kind === 'mcp' && /^https:\/\//i.test(config.url || config.serverUrl || '')) { add('mcp-remote', relative); return; }
    const command = config.command;
    if (typeof command !== 'string' || !command.trim()) { unresolved.push(`Missing ${kind} command`); return; }
    const tokens = [...command.trim().split(/\s+/), ...(Array.isArray(config.args) ? config.args : [])];
    const script = typeof tokens[1] === 'string' && /\.(?:[cm]?js|py)$/.test(tokens[1]) ? tokens[1] : null;
    const normalized = script?.replace(/^\$\{PLUGIN_ROOT\}\//, '').replace(/^\.\//, '');
    if (!/^(?:node|python|python3)$/.test(tokens[0]) || !normalized || normalized.startsWith('/') || normalized.includes('..') || normalized.includes('\\') || normalized.includes(':')) {
      unresolved.push(`Unproven external or unsupported ${kind} command: ${relative}`); return;
    }
    if (!(await read(normalized))?.trim()) { unresolved.push(`Missing local ${kind} entry: ${normalized}`); return; }
    add(kind, normalized);
    evidence.limitations.push('Runtime dependencies were not installed or executed');
  };
  const mcp = await read('mcp_config.json');
  if (mcp !== null) {
    const config = JSON.parse(mcp);
    const servers = config.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers) || !Object.keys(servers).length) unresolved.push('MCP configuration has no servers');
    else for (const server of Object.values(servers)) await inspectCommand(server, 'mcp_config.json', 'mcp');
  }
  const sidecar = await read('sidecar.json');
  if (sidecar !== null) await inspectCommand(JSON.parse(sidecar), 'sidecar.json', 'sidecar');
  if (await read('hooks.json') !== null || await read('hooks/hooks.json') !== null) unresolved.push('Hook lifecycle compatibility requires review');
  if (!evidence.capabilities.length) unresolved.push('No meaningful supported host entry was proven');
  evidence.limitations = [...new Set([...evidence.limitations, ...unresolved])].slice(0, 32).map((value) => value.slice(0, 500));
  return { compatible: unresolved.length === 0, evidence, reason: unresolved.join('; ').slice(0, 1000) };
}
