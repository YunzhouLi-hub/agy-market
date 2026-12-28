import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseManifest, releaseChannels, signingBytes, verifyReleaseZip } from '../packages/plugin/server/release-channels.mjs';

const json = value => JSON.stringify(value, null, 2) + '\n';
const publicBytes = key => key.export({ format: 'der', type: 'spki' }).toString('base64');

export function channelConfig(env) {
  const { AGY_RELEASE_PUBLIC_KEY: publicKey = '', AGY_NPM_PACKAGE: npmPackage = '', AGY_CDN_ORIGIN: cdn = '' } = env;
  const config = { publicKey, npmPackage, cdn, raw: true };
  releaseChannels(config);
  return config;
}

export function generateManifest(config, version, zip, notes, secret) {
  const manifest = {
    schema: 1, version, filename: 'agy-market-v' + version + '.zip', size: zip.length,
    sha256: createHash('sha256').update(zip).digest('hex'), publishedAt: new Date().toISOString(), notes
  };
  if (config.publicKey || secret) {
    if (!secret || !config.publicKey) throw new Error('Both AGY_RELEASE_PUBLIC_KEY and AGY_RELEASE_PRIVATE_KEY are required');
    const key = createPrivateKey({ key: Buffer.from(secret, 'base64'), type: 'pkcs8', format: 'der' });
    if (publicBytes(createPublicKey(key)) !== config.publicKey) throw new Error('Release signing key mismatch');
    manifest.signature = sign(null, signingBytes(manifest), key).toString('base64');
  }
  return readReleaseManifest(manifest, config.publicKey);
}

export async function preparePublication(dist, tag, env, step) {
  const config = channelConfig(env);
  const dir = path.join(dist, 'agy-market');
  const { version } = JSON.parse(await fs.readFile(path.join(dir, 'plugin.json'), 'utf8'));
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag !== 'v' + version) throw new Error('Release tag and plugin version must match');
  if (step === 'configure') {
    await fs.writeFile(path.join(dir, 'server', 'release-config.mjs'), 'export const releaseConfig = Object.freeze(' + JSON.stringify(config) + ');\n');
    return;
  }
  if (step !== 'manifest' && step !== 'resume') throw new Error('Unknown release step');
  const filename = 'agy-market-' + tag + '.zip';
  const zip = await fs.readFile(path.join(dist, filename));
  const manifest = step === 'resume'
    ? readReleaseManifest(JSON.parse(await fs.readFile(path.join(dist, 'latest.json'), 'utf8')), config.publicKey)
    : generateManifest(config, version, zip, env.AGY_RELEASE_NOTES || '', env.AGY_RELEASE_PRIVATE_KEY);
  if (manifest.version !== version) throw new Error('Published manifest and tag disagree');
  verifyReleaseZip(zip, manifest);
  if ((await fs.readFile(path.join(dist, 'sha256sums.txt'), 'utf8')).trim() !== manifest.sha256 + '  ' + filename) {
    throw new Error('Release checksums disagree');
  }
  if (step === 'manifest') await fs.writeFile(path.join(dist, 'latest.json'), json(manifest));
  if (!config.npmPackage) return;
  const npm = path.join(dist, 'npm');
  await fs.mkdir(npm);
  await fs.writeFile(path.join(npm, 'package.json'), json({
    name: config.npmPackage, version, description: 'AGY Market signed release bundle', license: 'MIT',
    files: [filename, 'latest.json'], agyMarketRelease: manifest
  }));
  await fs.copyFile(path.join(dist, 'latest.json'), path.join(npm, 'latest.json'));
  await fs.writeFile(path.join(npm, filename), zip);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , step, file] = process.argv;
  if (step === 'keygen') {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const relative = file && path.relative(root, path.join(await fs.realpath(path.dirname(file)), path.basename(file)));
    if (!file || !path.isAbsolute(file) || !(path.isAbsolute(relative) || relative.startsWith('..' + path.sep))) {
      throw new Error('Specify an absolute key file outside the repository');
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const secret = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    await fs.writeFile(file, secret, { mode: 0o600, flag: 'wx' });
    console.log('AGY_RELEASE_PUBLIC_KEY=' + publicBytes(publicKey));
  } else {
    await preparePublication('dist', process.env.GITHUB_REF_NAME, process.env, step);
  }
}
