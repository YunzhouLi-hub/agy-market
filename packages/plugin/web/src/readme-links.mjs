const rawOrigin = 'https://raw.githubusercontent.com';
const readmeName = /^readme(?:[._-][a-z]{2,3}(?:[._-][a-z0-9]{2,8})*)?\.(?:md|markdown)$/i;

export function resolveReadmeFile(href, item) {
  const { owner, name, defaultBranch } = item.repo || {};
  if (!owner || !name || !href || href.startsWith('#') || /[\\\x00-\x1f]/.test(href)) return null;
  let base, target;
  try {
    base = new URL(item.readmeUrl);
    target = new URL(href, base);
  } catch {
    return null;
  }
  const repoPath = '/' + owner + '/' + name + '/';
  if (base.origin !== rawOrigin || base.username || base.password ||
      !base.pathname.toLowerCase().startsWith(repoPath.toLowerCase())) return null;
  const source = base.pathname.slice(repoPath.length);
  const ref = defaultBranch && source.startsWith(defaultBranch + '/') ? defaultBranch : source.split('/')[0];
  if (!ref || target.username || target.password || /%(?:2f|5c)/i.test(target.pathname)) return null;
  const prefix = repoPath + ref + '/';
  if (href.startsWith('/') && !href.startsWith('//')) target = new URL(rawOrigin + prefix + href.slice(1));
  if (target.origin === 'https://github.com') {
    const blob = repoPath + 'blob/';
    if (!target.pathname.toLowerCase().startsWith(blob.toLowerCase())) return null;
    target = new URL(rawOrigin + repoPath + target.pathname.slice(blob.length) + target.search + target.hash);
  }
  if (target.origin !== rawOrigin || !target.pathname.toLowerCase().startsWith(repoPath.toLowerCase())) return null;
  const path = target.pathname.slice(repoPath.length);
  if (!path.startsWith(ref + '/')) return null;
  return target;
}

export function resolveReadmeLink(href, item) {
  const target = resolveReadmeFile(href, item);
  if (!target || !readmeName.test(target.pathname.split('/').at(-1))) return null;
  target.search = '';
  target.hash = '';
  return target.href;
}
