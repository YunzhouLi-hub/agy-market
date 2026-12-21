import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { isRepositorySubdir } from '../../shared/src/index.mjs';
import { fetchWithFallback, isTransientNetworkError } from './network.mjs';

const GIT_SHA = /^[a-f0-9]{40}$/;
const FAST_FILE_LIMIT = 40;
const FAST_TOTAL_LIMIT = 8 * 1024 * 1024;

function isGitSha(value) {
  return typeof value === 'string' && GIT_SHA.test(value);
}

function packageApiBase(owner, repo) {
  if (typeof owner !== 'string' || !/^[a-z0-9][a-z0-9-]{0,38}$/i.test(owner) ||
      typeof repo !== 'string' || !/^(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo)) {
    throw new Error('Invalid GitHub repository identity');
  }
  return `https://api.github.com/repos/${owner}/${repo}`;
}

export async function resolvePackageCommit(source, { token, fetchImpl, useDefaultBranch, signal }) {
  const apiBase = packageApiBase(source.owner, source.repoName);
  const request = {
    expect: 'json',
    headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    directOnly: true,
    fetchImpl,
    signal
  };
  const branch = useDefaultBranch
    ? (await fetchWithFallback(apiBase, request)).data?.default_branch
    : source.branch;
  if (typeof branch !== 'string' || !branch || /[\u0000-\u001f]/.test(branch)) {
    throw new Error('Invalid GitHub package ref');
  }
  const { data: commit } = await fetchWithFallback(`${apiBase}/commits/${encodeURIComponent(branch)}`, request);
  if (!isGitSha(commit?.sha) || !isGitSha(commit?.commit?.tree?.sha)) {
    throw new Error('GitHub response does not identify an immutable commit and tree');
  }
  return { branch, sha: commit.sha, parents: commit.parents, treeSha: commit.commit.tree.sha, date: commit.commit.committer?.date || commit.commit.author?.date || '', apiBase, request };
}

export async function readPackageTree(commit, subdir) {
  const readTree = async (sha, recursive = false) => {
    const { data } = await fetchWithFallback(
      `${commit.apiBase}/git/trees/${sha}${recursive ? '?recursive=1' : ''}`, commit.request
    );
    if (data?.sha !== sha || data.truncated !== false || !Array.isArray(data.tree)) {
      throw new Error('GitHub package integrity: incomplete or mismatched commit tree');
    }
    return data.tree;
  };

  let treeSha = commit.treeSha;
  for (const segment of subdir ? subdir.split('/') : []) {
    const entries = await readTree(treeSha);
    const directory = entries.find((entry) => entry.path === segment);
    if (directory?.type !== 'tree' || !isGitSha(directory.sha)) {
      throw new Error(`GitHub package subdirectory was not found in commit ${commit.sha.slice(0, 12)}`);
    }
    treeSha = directory.sha;
  }

  const files = new Map();
  const paths = new Set();
  for (const entry of await readTree(treeSha, true)) {
    const relative = entry.path;
    if (!relative || !isRepositorySubdir(relative)) {
      throw new Error('GitHub package integrity: unsafe path in commit tree');
    }
    const key = process.platform === 'win32' ? relative.toLowerCase() : relative;
    if (paths.has(key)) throw new Error('GitHub package integrity: conflicting paths in commit tree');
    paths.add(key);
    if (entry.type === 'tree') continue;
    if (entry.type !== 'blob' || !['100644', '100755'].includes(entry.mode) || !isGitSha(entry.sha) ||
        !Number.isSafeInteger(entry.size) || entry.size < 0) {
      throw new Error('GitHub package integrity: unsupported entry in commit tree');
    }
    files.set(relative, entry);
  }
  if (!files.size) throw new Error('GitHub package integrity: commit tree contains no installable files');
  return files;
}

export async function tryDownloadPackageFiles(source, commit, files, stagingDir, fetchImpl, { signal, onProgress } = {}) {
  if (!source.subdir || files.size > FAST_FILE_LIMIT ||
      [...files.values()].reduce((total, entry) => total + entry.size, 0) > FAST_TOTAL_LIMIT) {
    return false;
  }
  const totalBytes = [...files.values()].reduce((total, entry) => total + entry.size, 0);
  let downloadedBytes = 0;
  for (const [relative, entry] of files) {
    signal?.throwIfAborted();
    const filePath = `${source.subdir}/${relative}`.split('/').map(encodeURIComponent).join('/');
    let bytes;
    try {
      const response = await fetchWithFallback(
        `https://raw.githubusercontent.com/${source.owner}/${source.repoName}/${commit.sha}/${filePath}`,
        { expect: 'binary', timeoutMs: 10000, directOnly: true, maxBytes: Math.max(1, entry.size), fetchImpl, signal,
          onProgress: (progress) => onProgress?.({ receivedBytes: downloadedBytes + progress.receivedBytes, totalBytes }) }
      );
      bytes = response.buffer;
    } catch (err) {
      signal?.throwIfAborted();
      if (err.name === 'AbortError') throw err;
      if (isTransientNetworkError(err) || err.code === 'AGY_RESPONSE_TIMEOUT') {
        console.warn('[agy-market:network] Raw file download interrupted; trying the pinned archive',
          commit.sha.slice(0, 12), err.code || err.httpStatus);
        return false;
      }
      if (err.httpStatus !== 404) throw err;
      if (!commit.request.headers.Authorization) {
        // Raw content may be unavailable even though the commit is available as an archive.
        console.error(`[agy-market] GitHub raw file unavailable for commit ${commit.sha.slice(0, 12)}. Trying its archive.`);
        return false;
      }
      const { data } = await fetchWithFallback(`${commit.apiBase}/git/blobs/${entry.sha}`, {
        ...commit.request,
        maxBytes: Math.ceil(entry.size * 1.5) + 4096
      });
      if (data?.sha !== entry.sha || data?.size !== entry.size || data?.encoding !== 'base64' || typeof data?.content !== 'string') {
        throw new Error('GitHub package integrity: invalid blob response');
      }
      bytes = Buffer.from(data.content, 'base64');
    }
    signal?.throwIfAborted();
    const destination = path.join(stagingDir, ...relative.split('/'));
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: 'wx' });
    downloadedBytes += bytes.length;
    await onProgress?.({ receivedBytes: downloadedBytes, totalBytes });
  }
  return true;
}

function removeCrBeforeLf(bytes) {
  let written = 0;
  for (let offset = 0; offset < bytes.length; offset += 1) {
    if (bytes[offset] === 0x0d && bytes[offset + 1] === 0x0a) continue;
    bytes[written] = bytes[offset];
    written += 1;
  }
  return bytes.subarray(0, written);
}

async function verifyStagedBlob(file, relative, actualSize, expected, allowArchiveCrlf) {
  const hash = crypto.createHash('sha1').update(`blob ${expected.size}\0`);
  let restored = null;
  if (actualSize === expected.size) {
    for await (const chunk of createReadStream(file)) hash.update(chunk);
  } else {
    const extraBytes = actualSize - expected.size;
    if (!allowArchiveCrlf || extraBytes <= 0 || extraBytes > expected.size) {
      throw new Error(`GitHub package integrity: file size mismatch for ${relative}`);
    }
    // Codeload can apply checkout line endings. Stage the exact Git blob bytes before scanning.
    restored = removeCrBeforeLf(await fs.readFile(file));
    if (restored.length !== expected.size) {
      throw new Error(`GitHub package integrity: file size mismatch for ${relative}`);
    }
    hash.update(restored);
  }

  if (hash.digest('hex') !== expected.sha) {
    throw new Error(`GitHub package integrity: file hash mismatch for ${relative}`);
  }
  if (restored) await fs.writeFile(file, restored);
  return restored !== null;
}

export async function verifyPackageFiles(stagingDir, files, { allowArchiveCrlf = false } = {}) {
  const directories = new Set();
  for (const relative of files.keys()) {
    for (let index = relative.lastIndexOf('/'); index !== -1; index = relative.lastIndexOf('/', index - 1)) {
      directories.add(relative.slice(0, index));
    }
  }
  let verified = 0;
  let restoredLineEndings = 0;
  async function walk(dir, prefix) {
    for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
      const relative = `${prefix}${entry.name}`;
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!directories.has(relative)) {
          throw new Error(`GitHub package integrity: unexpected directory ${relative}`);
        }
        await walk(file, `${relative}/`);
        continue;
      }
      const expected = files.get(relative);
      if (!entry.isFile() || !expected) {
        throw new Error(`GitHub package integrity: unexpected package entry ${relative}`);
      }
      const { size } = await fs.stat(file);
      if (await verifyStagedBlob(file, relative, size, expected, allowArchiveCrlf)) restoredLineEndings += 1;
      verified += 1;
    }
  }
  await walk(stagingDir, '');
  if (verified !== files.size) throw new Error('GitHub package integrity: downloaded package is missing files');
  return { restoredLineEndings };
}

// Recovery verifies the installed Git-owned files without rewriting line endings
// or treating extra local files as part of the Git package.
export async function verifyInstalledGitFiles(directory, files) {
  for (const [relative, expected] of files) {
    const file = path.join(directory, ...relative.split('/'));
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('安装程序文件不是普通文件：' + relative);
    await verifyStagedBlob(file, relative, stat.size, expected, false);
  }
}
