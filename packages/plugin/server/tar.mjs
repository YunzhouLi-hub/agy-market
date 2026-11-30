import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { isPortablePathSegment } from '../../shared/src/index.mjs';

const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MiB
const DEFAULT_MAX_FILES = 5000;
const gunzip = promisify(zlib.gunzip);
const inflateRaw = promisify(zlib.inflateRaw);

function readNullTerminated(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const idx = slice.indexOf(0);
  return (idx === -1 ? slice : slice.subarray(0, idx)).toString('utf8');
}

function parseOctal(str) {
  const cleaned = str.replace(/\0/g, '').trim();
  if (!cleaned) return 0;
  if (!/^[0-7]+$/.test(cleaned)) throw new Error('Invalid TAR entry size');
  return Number.parseInt(cleaned, 8);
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
  // Include space for TAR headers, padding and PAX records in the decompressor's cap.
  const maxOutputLength = maxBytes + Math.min(16 * 1024 * 1024, (maxFiles + 1) * 4096 + 64 * 1024);
  let tarBuf;
  try {
    tarBuf = await gunzip(gzipBuffer, { maxOutputLength });
  } catch (err) {
    if (err.code === 'ERR_BUFFER_TOO_LARGE') {
      throw new Error(`TAR decompression size limit exceeded (${maxOutputLength} bytes)`, { cause: err });
    }
    throw err;
  }
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true });
  const cleanSubdir = String(subdir || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const subdirPrefix = cleanSubdir ? `${cleanSubdir}/` : '';

  let offset = 0;
  let fileCount = 0;
  let totalBytes = 0;
  let entryCount = 0;
  let paxPathOverride = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end of archive
    if (header.every((b) => b === 0)) break;
    entryCount += 1;
    if (entryCount > maxFiles * 4 + 16) throw new Error('TAR archive has too many entries');

    const name = readNullTerminated(header, 0, 100);
    const size = parseOctal(readNullTerminated(header, 124, 12));
    const typeFlag = String.fromCharCode(header[156] || 48);
    const linkName = readNullTerminated(header, 157, 100);
    const prefix = readNullTerminated(header, 345, 155);

    offset += 512;
    const padded = Math.ceil(size / 512) * 512;
    if (offset + padded > tarBuf.length) throw new Error('Truncated TAR entry');
    const dataBlock = tarBuf.subarray(offset, offset + size);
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
    if (!strippedParts.every(isPortablePathSegment)) {
      throw new Error(`Unsafe archive path: ${rawEntryPath}`);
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
 * Pure Node.js .zip extractor using Central Directory + bounded zlib inflation
 * with Zip-Slip, symlink, decompression bomb, and subdir guards.
 */
export async function safeExtractZip(
  zipBuffer,
  destDir,
  {
    stripComponents = 1,
    subdir = '',
    maxBytes = DEFAULT_MAX_BYTES,
    maxFiles = DEFAULT_MAX_FILES
  } = {}
) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const resolvedDest = path.resolve(destDir);
  await fs.mkdir(resolvedDest, { recursive: true });
  const cleanSubdir = String(subdir || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const subdirPrefix = cleanSubdir ? `${cleanSubdir}/` : '';

  // Locate End of Central Directory (PK\x05\x06)
  const minOffset = Math.max(0, buf.length - 65557);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid ZIP archive: missing End of Central Directory');
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  if (totalEntries > maxFiles * 4 + 16) throw new Error('ZIP archive has too many entries');
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  let cursor = cdOffset;
  let fileCount = 0;
  let totalBytes = 0;

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error('Invalid ZIP Central Directory header');
    }
    const method = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const extAttrs = buf.readUInt32LE(cursor + 38);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);
    const rawEntryPath = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');
    cursor += 46 + nameLen + extraLen + commentLen;

    // Check Unix symlink bit (0o120000) in upper 16 bits of external attributes
    if (((extAttrs >>> 16) & 0o170000) === 0o120000) {
      throw new Error(`Unsafe archive link entry blocked: ${rawEntryPath}`);
    }

    const isDir = rawEntryPath.endsWith('/') || rawEntryPath.endsWith('\\');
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
    if (!strippedParts.every(isPortablePathSegment)) {
      throw new Error(`Unsafe archive path: ${rawEntryPath}`);
    }

    const outPath = path.resolve(resolvedDest, ...strippedParts);
    if (outPath !== resolvedDest && !outPath.startsWith(resolvedDest + path.sep)) {
      throw new Error(`Archive entry escapes target directory: ${rawEntryPath}`);
    }

    if (isDir) {
      await fs.mkdir(outPath, { recursive: true });
      continue;
    }

    fileCount += 1;
    if (fileCount > maxFiles) {
      throw new Error(`Archive exceeds max file count (${maxFiles})`);
    }
    if (totalBytes + uncompressedSize > maxBytes) {
      throw new Error(`Archive exceeds max unpacked size (${maxBytes} bytes)`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for ${rawEntryPath}`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    if (dataStart + compressedSize > buf.length) throw new Error(`Truncated ZIP data for ${rawEntryPath}`);
    const compData = buf.subarray(dataStart, dataStart + compressedSize);

    let fileData;
    if (method === 0) {
      if (compressedSize !== uncompressedSize) throw new Error(`Invalid ZIP entry size for ${rawEntryPath}`);
      fileData = compData;
    } else if (method === 8) {
      fileData = await inflateRaw(compData, { maxOutputLength: Math.max(1, uncompressedSize) });
    } else {
      throw new Error(`Unsupported ZIP compression method (${method}) for ${rawEntryPath}`);
    }

    if (fileData.length !== uncompressedSize) throw new Error(`Invalid ZIP entry size for ${rawEntryPath}`);
    totalBytes += fileData.length;
    if (totalBytes > maxBytes) {
      throw new Error(`Archive exceeds max unpacked size (${maxBytes} bytes)`);
    }
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, fileData);
  }

  return { fileCount, totalBytes };
}

/**
 * Auto-detects .tar.gz vs .zip by magic bytes and extracts safely.
 */
export async function safeExtractArchive(archiveBuffer, destDir, opts = {}) {
  const buf = Buffer.isBuffer(archiveBuffer) ? archiveBuffer : Buffer.from(archiveBuffer);
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return safeExtractTarGz(buf, destDir, opts);
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return safeExtractZip(buf, destDir, opts);
  }
  throw new Error('Unsupported archive format (expected .tar.gz or .zip)');
}

/**
 * Helper used in tests to build a valid .zip buffer from { path, content, symlink? } entries.
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content || '', 'utf8');
    const compressed = zlib.deflateRawSync(rawBuf);
    const crc = zlib.crc32 ? zlib.crc32(rawBuf) >>> 0 : 0;
    const extAttr = entry.symlink ? (0o120777 << 16) >>> 0 : 0;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(8, 8); // deflate
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(rawBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4); // UNIX version made by
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(rawBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(extAttr, 38);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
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
