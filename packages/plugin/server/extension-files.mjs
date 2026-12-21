import fs from 'node:fs/promises';
import path from 'node:path';
import { isRepositorySubdir } from '../../shared/src/index.mjs';
import { marketUpdatePackageInventory } from './market-update-worker.mjs';

const key = (name) => process.platform === 'win32' ? name.toLowerCase() : name;
export const isMutableExtensionFile = (name) => /^(?:config\.json$|\.env(?:\.[^/]+)?$|data\/)/i.test(name) &&
  !/^\.env\.(?:example|sample|template)$/i.test(name);

function inventoryMap(inventory) {
  if (inventory?.version !== 1 || !inventory.files || typeof inventory.files !== 'object' || Array.isArray(inventory.files)) {
    throw new Error('扩展文件清单无效，请检查安装记录');
  }
  const files = new Map();
  for (const [name, hash] of Object.entries(inventory.files)) {
    if (!isRepositorySubdir(name) || !/^[a-f0-9]{64}$/.test(hash) || files.has(key(name))) {
      throw new Error('扩展文件清单包含无效路径、摘要或重复文件');
    }
    files.set(key(name), { name, hash });
  }
  return files;
}

export async function inspectInstalledProgram(target, inventory) {
  const current = inventoryMap(await marketUpdatePackageInventory(target));
  if (inventory === undefined) {
    return { missing: [], modified: [], count: 0, untrackedProgram: [...current.keys()].some(name => !isMutableExtensionFile(name)) };
  }
  const expected = inventoryMap(inventory);
  const missing = [];
  const modified = [];
  let count = 0;
  for (const [name, file] of expected) {
    if (isMutableExtensionFile(name)) continue;
    count++;
    if (!current.has(name)) missing.push(file.name);
    else if (current.get(name).hash !== file.hash) modified.push(file.name);
  }
  if (!count) throw new Error('安装记录没有可核对的程序文件');
  return { missing, modified, count };
}

// Receipts describe only the installed package, never user data merged into it.
export async function planExtensionFiles(target, incomingInventory, previousInventory) {
  const current = inventoryMap(await marketUpdatePackageInventory(target));
  const incoming = inventoryMap(incomingInventory);
  const previous = previousInventory === undefined ? null : inventoryMap(previousInventory);
  const directories = new Set();
  for (const name of incoming.keys()) {
    let parent = path.posix.dirname(name);
    while (parent !== '.') { directories.add(parent); parent = path.posix.dirname(parent); }
  }
  const preserved = [];
  const conflicts = [];
  for (const [name, file] of current) {
    const next = incoming.get(name);
    const old = previous?.get(name);
    const preserve = isMutableExtensionFile(name);
    if (!preserve && old) {
      if (file.hash !== old.hash && file.hash !== next?.hash) {
        conflicts.push(file.name);
      }
      continue;
    }
    if (!preserve && !previous && next) continue;
    if (!preserve && next) {
      if (file.hash !== next.hash) conflicts.push(file.name);
      continue;
    }
    let parent = path.posix.dirname(name);
    let blocked = directories.has(name);
    while (parent !== '.') {
      if (incoming.has(parent)) blocked = true;
      parent = path.posix.dirname(parent);
    }
    if (blocked) conflicts.push(file.name);
    else preserved.push({ path: file.name, destination: next?.name || file.name });
  }
  if (conflicts.length) {
    throw Object.assign(new Error('AGY_LOCAL_FILE_CONFLICT: 本地文件与更新包存在覆盖冲突，请备份并处理后重新扫描：' +
      conflicts.slice(0, 12).join('、') + (conflicts.length > 12 ? `（共 ${conflicts.length} 项）` : '')), {
      code: 'AGY_LOCAL_FILE_CONFLICT', paths: conflicts
    });
  }
  return {
    preserved,
    legacy: previous === null,
    requiresReview: previous === null ? preserved.length > 0 : preserved.some((file) => !isMutableExtensionFile(file.path))
  };
}

export async function preserveExtensionFiles(backup, staged, plan) {
  for (const file of plan.preserved) {
    const destination = path.join(staged, ...file.destination.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.copyFile(path.join(backup, ...file.path.split('/')), destination);
  }
}
