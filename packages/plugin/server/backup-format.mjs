import { EXTENSION_TYPES, isPortablePathSegment, isRepositorySubdir, parseGitHubUrl } from '../../shared/src/index.mjs';

export function validateBackupItem(item, { requirePinned = false } = {}) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || typeof item.id !== 'string' ||
      !item.id.trim() || item.id.length > 512 || /[\u0000-\u001f\u007f]/.test(item.id) ||
      ['__proto__', 'constructor', 'prototype'].includes(item.id)) throw new Error('备份扩展 ID 无效');
  const result = { id: item.id, repoUrl: item.repoUrl || '', branch: item.branch || '',
    subdir: item.subdir || '', commitSha: item.commitSha || '', type: item.type || '',
    installDirName: item.installDirName || '', version: item.version || '' };
  for (const value of Object.values(result)) {
    if (typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value)) throw new Error('备份扩展字段无效');
  }
  if (result.repoUrl) {
    const parsed = parseGitHubUrl(result.repoUrl);
    if (result.repoUrl.replace(/\/$/, '').toLowerCase() !== parsed.url.toLowerCase()) throw new Error('备份来源必须是 GitHub 仓库根地址，子目录需单独声明');
    result.repoUrl = parsed.url;
  }
  if (!isRepositorySubdir(result.subdir) || result.installDirName && !isPortablePathSegment(result.installDirName) ||
      result.type && !EXTENSION_TYPES.includes(result.type) || result.commitSha && !/^[a-f0-9]{40}$/i.test(result.commitSha)) {
    throw new Error('备份目录、类型或提交哈希无效');
  }
  result.commitSha = result.commitSha.toLowerCase();
  result.sourceRequiresConfirmation = item.sourceRequiresConfirmation === true;
  if (requirePinned && (result.sourceRequiresConfirmation || !result.repoUrl || !result.commitSha ||
      !result.installDirName || !result.type || !result.branch)) throw new Error('备份缺少已确认的来源、固定提交、分支、类型或安装目录，不能自动恢复');
  return result;
}

export function validateBackupManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.items) || manifest.items.length > 50000 ||
      manifest.schemaVersion && !['1.0.0', '1.1.0'].includes(manifest.schemaVersion)) throw new Error('无效或不支持的备份清单格式');
  const ids = new Set();
  const items = manifest.items.map((item) => {
    const checked = validateBackupItem(item);
    if (ids.has(checked.id)) throw new Error('备份包含重复扩展 ID：' + checked.id);
    ids.add(checked.id);
    return checked;
  });
  return { ...manifest, items };
}

export function sameBackupSource(item, record) {
  return Boolean(record?.source?.repoUrl) &&
    parseGitHubUrl(record.source.repoUrl).url.toLowerCase() === item.repoUrl.toLowerCase() &&
    (record.source.subdir || '') === item.subdir && record.type === item.type &&
    record.installDirName === item.installDirName && record.source.branch === item.branch;
}
