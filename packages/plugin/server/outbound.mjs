import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP } from 'node:net';

const blockedIPv4 = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3]
]) {
  blockedIPv4.addSubnet(network, prefix);
}

// Accept globally routed IPv6 unicast, excluding special-purpose assignments.
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const blockedIPv6 = new BlockList();
for (const [network, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blockedIPv6.addSubnet(network, prefix, 'ipv6');
}

export function unsafeOutboundUrl(reason) {
  const error = new Error(`Outbound request blocked: ${reason}`);
  error.code = 'UNSAFE_OUTBOUND_URL';
  return error;
}

function publicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !blockedIPv4.check(address, 'ipv4');
  if (family === 6) return globalIPv6.check(address, 'ipv6') && !blockedIPv6.check(address, 'ipv6');
  return false;
}

function bareHost(url) {
  return url.hostname.replace(/^\[|\]$/g, '');
}

export function parsePublicUrl(input) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw unsafeOutboundUrl('invalid URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw unsafeOutboundUrl('expected HTTP(S) without URL credentials');
  }
  const host = bareHost(url);
  const dnsName = host.replace(/\.$/, '');
  if (isIP(host) ? !publicAddress(host) : !dnsName.includes('.') || /\.(?:localhost|local|internal|home\.arpa)$/.test(dnsName)) {
    throw unsafeOutboundUrl('destination address is not public');
  }
  return url;
}

export function parseWebDavUrl(input) {
  if (typeof input !== 'string' || !/^https:\/\//i.test(input.trim()) || /[\u0000-\u001f\u007f]/.test(input)) {
    throw new Error('请提供有效的 HTTPS WebDAV 文件 URL');
  }
  let url;
  try {
    url = new URL(input);
  } catch (error) {
    throw new Error('请提供有效的 HTTPS WebDAV 文件 URL', { cause: error });
  }
  if (url.username || url.password || url.hash) throw new Error('WebDAV 文件 URL 不能包含内嵌凭据或片段');
  return url;
}

function abortableLookup(host, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    dns.lookup(host, { all: true }).then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

async function pinnedLookup(url, signal) {
  const host = bareHost(url);
  if (isIP(host)) return undefined;
  const addresses = await abortableLookup(host, signal);
  if (addresses.length === 0 || addresses.some(({ address }) => !publicAddress(address))) {
    throw unsafeOutboundUrl('DNS lookup returned a non-public address');
  }
  // Keep the original hostname for HTTP Host and TLS verification. The socket
  // only receives the DNS answers vetted above and never resolves them again.
  return (_hostname, options, callback) => {
    if (options.all) callback(null, addresses);
    else callback(null, addresses[0].address, addresses[0].family);
  };
}

async function readPublicResponse(url, { headers, signal, fetchImpl }) {
  if (typeof fetchImpl === 'function' && fetchImpl !== globalThis.fetch) {
    return fetchImpl(url.href, { headers, signal, redirect: 'manual' });
  }

  const lookup = await pinnedLookup(url, signal);
  const transport = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const request = transport.get(url, {
      agent: false,
      autoSelectFamily: true,
      headers: { ...headers, 'Accept-Encoding': 'identity' },
      lookup,
      rejectUnauthorized: true,
      signal
    }, (response) => resolve({
      status: response.statusCode,
      ok: response.statusCode >= 200 && response.statusCode < 300,
      headers: { get: (key) => response.headers[key.toLowerCase()] },
      body: response
    }));
    request.once('error', reject);
  });
}

export function disposeResponse(response) {
  if (response?.body?.destroy) response.body.destroy();
  else if (response?.body?.cancel && !response.body.locked) {
    response.body.cancel().catch(() => {});
  }
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

export async function fetchPublicResponse(input, { headers, signal, fetchImpl, redirectOrigins }) {
  let url = parsePublicUrl(input);
  for (let hop = 0; hop <= 5; hop += 1) {
    const response = await readPublicResponse(url, { headers, signal, fetchImpl });
    if (response.redirected) {
      disposeResponse(response);
      throw unsafeOutboundUrl('redirect was followed outside the request policy');
    }
    if (!REDIRECT_STATUS.has(response.status)) return response;

    const location = response.headers?.get?.('location');
    disposeResponse(response);
    if (!location || hop === 5) throw unsafeOutboundUrl('invalid redirect or redirect limit reached');
    let next;
    try {
      next = new URL(location, url);
    } catch {
      throw unsafeOutboundUrl('invalid redirect destination');
    }
    url = parsePublicUrl(next);
    if (redirectOrigins && (url.protocol !== 'https:' || !redirectOrigins.has(url.origin))) {
      throw unsafeOutboundUrl('redirect destination is outside the allowed origins');
    }
  }
}

export async function readResponseBuffer(response, maxBytes, onProgress) {
  const declaredLength = response.headers?.get?.('content-length');
  const oversized = () => Object.assign(new Error(`Response exceeds maximum size (${maxBytes} bytes)`), {
    code: 'RESPONSE_TOO_LARGE'
  });
  const length = /^\d+$/.test(declaredLength || '') ? Number(declaredLength) : null;
  if (length > maxBytes) throw oversized();
  const encoding = response.headers?.get?.('content-encoding');
  const totalBytes = length > 0 && (!encoding || encoding.toLowerCase() === 'identity') ? length : null;
  const report = (receivedBytes) => onProgress?.({
    receivedBytes, totalBytes: receivedBytes <= totalBytes ? totalBytes : null
  });
  await report(0);
  if (!response.body) {
    if (!response.arrayBuffer) return Buffer.alloc(0);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw oversized();
    await report(buffer.length);
    return buffer;
  }

  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > maxBytes) throw oversized();
    chunks.push(buffer);
    await report(size);
  }
  return Buffer.concat(chunks, size);
}
