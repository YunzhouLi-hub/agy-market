const rawOrigin = 'https://raw.githubusercontent.com';

function locale(value) {
  if (/^(?:zh(?:[-_.](?:hans(?:[-_.]cn)?|cn))?|cn|简体中文|中文|chinese(?: \(simplified\))?)$/i.test(value)) return 'zh-CN';
  if (/^(?:en(?:[-_.](?:us|gb))?|english)$/i.test(value)) return 'en';
  return '';
}

export function documentLanguage(url) {
  const segments = new URL(url).pathname.split('/');
  const stem = segments.pop().replace(/\.(?:md|markdown)$/i, '');
  if (/^readme$/i.test(stem)) {
    const parent = segments.length > 4 ? segments.at(-1) : '';
    return locale(parent);
  }
  return locale(stem.replace(/^readme[._-]/i, ''));
}

function readmeDirectory(url) {
  const segments = new URL(url).pathname.split('/');
  const stem = segments.pop().replace(/\.(?:md|markdown)$/i, '');
  if (/^readme$/i.test(stem)) {
    if (segments.length > 4 && locale(segments.at(-1))) segments.pop();
  } else if (!locale(stem.replace(/^readme[._-]/i, ''))) {
    return null;
  }
  return segments.join('/');
}

function languageChoice(item, target, label) {
  const selected = locale(label.trim().replace(/^[*_]+|[*_]+$/g, ''));
  if (!selected) return '';
  const declared = documentLanguage(target);
  if (declared && declared !== selected) return '';
  const source = readmeDirectory(item.readmeUrl);
  const destination = readmeDirectory(target);
  if (!source || !destination) return '';
  const root = readmeDirectory(item.rootReadmeUrl || item.readmeUrl);
  if (!root) return '';
  const related = dir => dir === root || dir === root + '/docs' || root === dir + '/docs';
  return related(source) && related(destination) ? selected : '';
}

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
  const namespace = source.match(/^refs\/(?:heads|tags)\//)?.[0] || '';
  const revision = source.slice(namespace.length);
  const ref = defaultBranch && revision.startsWith(defaultBranch + '/') ? defaultBranch : revision.split('/')[0];
  if (!ref || target.username || target.password || /%(?:2f|5c)/i.test(target.pathname)) return null;
  const prefix = base.pathname.slice(0, repoPath.length) + namespace + ref + '/';
  if (href.startsWith('/') && !href.startsWith('//')) target = new URL(rawOrigin + prefix + href.slice(1));
  if (target.origin === 'https://github.com') {
    const blob = repoPath + 'blob/';
    if (!target.pathname.toLowerCase().startsWith(blob.toLowerCase())) return null;
    target = new URL(rawOrigin + repoPath + target.pathname.slice(blob.length) + target.search + target.hash);
  }
  if (target.origin !== rawOrigin || !target.pathname.toLowerCase().startsWith(repoPath.toLowerCase())) return null;
  let path = target.pathname.slice(repoPath.length);
  // Only a branch may use both the short name and refs/heads/<name>.
  if (namespace === 'refs/tags/' || /^[a-f0-9]{40}$/i.test(ref)) {
    if (!path.startsWith(namespace + ref + '/')) return null;
    path = path.slice(namespace.length);
  } else {
    path = path.replace(/^refs\/heads\//, '');
  }
  if (!path.startsWith(ref + '/')) return null;
  target.pathname = prefix + path.slice(ref.length + 1);
  return target;
}

export function resolveReadmeLink(href, item, label = '') {
  if (href.startsWith('#')) return { kind: 'anchor', anchor: href.slice(1) };
  const target = resolveReadmeFile(href, item);
  if (!target) {
    if (!/^https?:\/\//i.test(href) || /[\\\x00-\x1f]/.test(href)) return null;
    try {
      const external = new URL(href);
      return external.username || external.password ? null : { kind: 'external', url: external.href };
    } catch {
      return null;
    }
  }
  if (!/\.(?:md|markdown)$/i.test(target.pathname)) {
    if (/^https?:\/\//i.test(href)) return { kind: 'external', url: href };
    const [, owner, name, ...path] = target.pathname.split('/');
    return { kind: 'external', url: 'https://github.com/' + owner + '/' + name + '/blob/' + path.join('/') + target.search + target.hash };
  }
  const anchor = target.hash.slice(1);
  target.search = '';
  target.hash = '';
  if (target.href === item.readmeUrl) return { kind: 'anchor', anchor };
  const language = anchor ? '' : languageChoice(item, target, label);
  return { kind: language ? 'language' : 'document', url: target.href, anchor, language };
}
