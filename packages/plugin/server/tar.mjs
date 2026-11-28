import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_MAX_FILES = 5000;

function readNullTerminated(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const idx = slice.indexOf(0);
  return (idx === -1 ? slice : slice.subarray(0, idx)).toString('utf8');
}

function parseOctal(str) {
  const cleaned = str.replace(/\0/g, '').trim();
  if (!cleaned) return 0;
  return parseInt(cleaned, 8);
}

/**
 * Pure Node.js .tar.gz extractor with Zip-Slip, symlink escape, size and file count guards.
 */
export async function safeExtractTarGz(
  gzipBuffer,
  destDir,
  {
    stripComponents = 1,
    subdir = '',
    maxBytes = DEFAULT_MAX_BYTES,
    maxFiles = DEFAULT_MAX_FILES
  } = {}
) {
  const tarBuf = zlib.gunzipSync(gzipBuffer);
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true });
  const cleanSubdir = String(subdir || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const subdirPrefix = cleanSubdir ? `${cleanSubdir}/` : '';

  let offset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let paxPathOverride = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive
    if (header.every((b) => b === 0)) break;

    const name = readNullTerminated(header, 0, 100);
    const size = parseOctal(readNullTerminated(header, 124, 12));
    const typeFlag = String.fromCharCode(header[156] || 48);
    const linkName = readNullTerminated(header, 157, 100);
    const prefix = readNullTerminated(header, 345, 155);

    offset += 512;
    const dataBlock = tarBuf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    // PAX extended header for long filenames
    if (typeFlag === 'x' || typeFlag === 'g') {
      const paxText = dataBlock.toString('utf8');
      const match = paxText.match(/\d+ path=([^\n]+)\n/);
      if (match) paxPathOverride = match[1];
      continue;
    }

    const rawEntryPath = paxPathOverride || (prefix ? `${prefix}/${name}` : name);
    paxPathOverride = null;

    if (!rawEntryPath || rawEntryPath === './') continue;

    // Strip leading archive root component (GitHub tarballs wrap everything in repo-sha/)
    const normalizedRel = rawEntryPath.replace(/\\/g, '/').replace(/^\/+/, '');
    const parts = normalizedRel.split('/').filter(Boolean);
    const strippedParts = parts.slice(stripComponents);
    if (strippedParts.length === 0) continue;

    if (strippedParts.some((p) => p === '..')) {
      throw new Error(`Zip-Slip path traversal blocked: ${rawEntryPath}`);
    }

    const strippedRel = strippedParts.join('/');
    if (cleanSubdir && strippedRel !== cleanSubdir && !strippedRel.startsWith(subdirPrefix)) {
      continue;
    }

    // Block symlinks and hardlinks to prevent escape & Windows non-admin failures
    if (typeFlag === '2' || typeFlag === '1') {
      throw new Error(`Unsafe archive link entry blocked: ${rawEntryPath} -> ${linkName}`);
    }

    const outPath = path.resolve(resolvedDest, ...strippedParts);
    if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Archive entry escapes target directory: ${rawEntryPath}`);
    }

    if (typeFlag === '5') {
      await fs.mkdir(outPath, { recursive: true });
      continue;
    }

    if (typeFlag === '0' || typeFlag === '\0') {
      fileCount += 1;
      totalBytes += size;
      if (fileCount > maxFiles) {
        throw new Error(`Archive exceeds max file count (${maxFiles})`);
      }
      if (totalBytes > maxBytes) {
        throw new Error(`Archive exceeds max unpacked size (${maxBytes} bytes)`);
      }
      await fs.mkdir(path.dirname(outPath), { recursive: true });
      await fs.writeFile(outPath, dataBlock);
    }
  }

  return { fileCount, totalBytes };
}

/**
 * Helper used in tests to create a valid .tar.gz buffer from an array of { path, content, typeFlag?, linkName? }
 */
export function createTarGzBuffer(entries) {
  const blocks = [];

  for (const entry of entries) {
    const contentBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content || '', 'utf8');
    const header = Buffer.alloc(512, 0);
    const typeFlag = entry.typeFlag || '0';

    header.write(entry.path.slice(0, 100), 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'utf8');
    header.write('0000000\0', 108, 8, 'utf8');
    header.write('0000000\0', 116, 8, 'utf8');
    header.write(contentBuf.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf8');
    header.write(Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0', 136, 12, 'utf8');
    header.fill(0x20, 148, 156);
    header.write(typeFlag, 156, 1, 'utf8');
    if (entry.linkName) {
      header.write(entry.linkName.slice(0, 100), 157, 100, 'utf8');
    }
    header.write('ustar\0', 257, 6, 'utf8');
    header.write('00', 263, 2, 'utf8');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf8');

    blocks.push(header);
    if (contentBuf.length > 0 && (typeFlag === '0' || typeFlag === '\0')) {
      blocks.push(contentBuf);
      const rem = contentBuf.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }

  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}
