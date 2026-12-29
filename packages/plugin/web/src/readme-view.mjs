import { createHeadingSlugger, documentLanguage, resolveReadmeLink, slugifyHeading } from './readme-links.mjs';

function captureReadingPosition(body) {
  const expanded = [];
  body.querySelectorAll('details').forEach((section, index) => {
    if (section.open) expanded.push(index);
  });
  const top = body.getBoundingClientRect().top;
  let heading;
  for (const element of body.querySelectorAll('[id^="readme-h-"]')) {
    const rect = element.getBoundingClientRect();
    if (!rect.height) continue;
    if (rect.top > top + 10) break;
    heading = { id: element.id, offset: rect.top - top };
  }
  const images = Array.from(body.querySelectorAll('img[data-proxy-src]')).slice(0, 30)
    .map(img => [img.naturalWidth, img.naturalHeight]);
  return { scroll: body.scrollTop, expanded, heading, images };
}

function restoreReadingPosition(body, position) {
  if (!position) {
    body.scrollTop = 0;
    return;
  }
  const sections = body.querySelectorAll('details');
  for (const index of position.expanded) {
    if (sections[index]) sections[index].open = true;
  }
  const images = body.querySelectorAll('img[data-proxy-src]');
  position.images.forEach(([width, height], index) => {
    const image = images[index];
    if (!image || !width || !height || image.hasAttribute('src')) return;
    image.width = width;
    image.height = height;
  });
  const { heading, scroll } = position;
  const rect = heading && body.querySelector('#' + CSS.escape(heading.id))?.getBoundingClientRect();
  body.scrollTop = rect?.height
    ? body.scrollTop + rect.top - body.getBoundingClientRect().top - heading.offset
    : scroll;
}

export function createReadmeView({ callAppTool, renderSafeMarkdown, hydrateReadmeImages, openExternalLink }) {
  const dialog = document.getElementById('detail-modal');
  const body = document.getElementById('detail-readme');
  const status = document.getElementById('detail-readme-status');
  const nav = document.getElementById('detail-readme-nav');
  const back = document.getElementById('detail-readme-back');
  const top = document.getElementById('detail-readme-top');
  const follow = document.getElementById('detail-readme-auto');
  const title = document.getElementById('detail-readme-title');
  let sequence = 0;
  let preferenceSequence = 0;

  async function open(item, lang) {
    const en = lang === 'en';
    const history = [];
    dialog.addEventListener('close', () => { history.length = 0; }, { once: true });
    const root = { url: item.readmeUrl };
    let current;
    let preference = 'auto';
    let preferenceError = '';
    async function languageSetting(language) {
      const result = await callAppTool('market_view_state', { readmePreference: { id: item.id, language } });
      if (!['auto', 'en', 'zh-CN'].includes(result.language)) throw new Error('Missing document language');
      return result.language;
    }

    async function loadPreference() {
      if (!item.id) return;
      const request = ++preferenceSequence;
      try {
        const saved = await languageSetting();
        if (request !== preferenceSequence) return;
        preference = saved;
        preferenceError = '';
      } catch (error) {
        console.warn('[agy-market:catalog] README preference read failed', item.id, error);
        if (request !== preferenceSequence) return;
        preferenceError = en ? 'Could not read language preference.' : '读取文档语言偏好失败。';
      }
    }

    function notice(message = '', retry) {
      status.textContent = message || preferenceError;
      status.hidden = !status.textContent;
      if (!retry) return;
      const button = document.createElement('button');
      button.className = 'btn';
      button.textContent = en ? 'Retry' : '重试';
      button.onclick = retry;
      status.append(button);
    }

    function jump(anchor) {
      if (!anchor) {
        body.scrollTop = 0;
        return;
      }
      let slug;
      try {
        slug = slugifyHeading(decodeURIComponent(anchor));
      } catch (error) {
        console.warn('[agy-market:catalog] Invalid document anchor', item.id, anchor, error);
      }
      const heading = slug && body.querySelector('#readme-h-' + CSS.escape(slug));
      if (!heading) return notice(en ? 'Section not found.' : '未找到对应章节。');
      for (let parent = heading.parentElement; parent !== body; parent = parent.parentElement) {
        if (parent.tagName === 'DETAILS') parent.open = true;
      }
      body.scrollTop += heading.getBoundingClientRect().top - body.getBoundingClientRect().top - 8;
    }

    async function read(target) {
      if (target.page) return target;
      const { markdown, fallback } = await callAppTool('catalog_readme', { readmeUrl: target.url });
      if (fallback || !markdown?.trim()) throw new Error('Document unavailable');
      const source = { ...item, rootReadmeUrl: root.url, readmeUrl: target.url };
      const page = document.createElement('div');
      page.innerHTML = renderSafeMarkdown(markdown, source);
      const headingSlug = createHeadingSlugger();
      for (const heading of page.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
        const slug = headingSlug(heading.textContent);
        if (slug) heading.id = 'readme-h-' + slug;
      }
      const languages = new Map();
      for (const link of page.querySelectorAll('a[data-doc-href]')) {
        const label = link.textContent.trim() || link.querySelector('img')?.alt || '';
        const dest = resolveReadmeLink(link.dataset.docHref, source, label);
        if (!dest) {
          link.replaceWith(...link.childNodes);
          continue;
        }
        if (dest.kind === 'language' && !languages.has(dest.language)) languages.set(dest.language, dest);
        link.onclick = (event) => {
          event.preventDefault();
          if (dest.kind === 'external') return openExternalLink(dest.url);
          return navigate(dest, dest.kind);
        };
      }
      let language = target.language || documentLanguage(source);
      if (!language && languages.size === 1) {
        const intro = Array.from(page.children).slice(0, 10).map(node => node.textContent).join(' ').slice(0, 500);
        if (languages.has('zh-CN') && /\bEnglish\b/i.test(intro)) language = 'en';
        if (languages.has('en') && /简体中文|中文/.test(intro)) language = 'zh-CN';
      }
      return { page, language, languages };
    }

    function show(target, result, action) {
      if (action === 'back') history.pop();
      else if (current && current.url !== target.url) {
        // Keep just the previous page alive. Older entries retain only reading state.
        if (history.length) delete history.at(-1).page;
        const position = captureReadingPosition(body);
        const page = document.createDocumentFragment();
        page.append(...body.childNodes);
        history.push({ ...current, position, page });
        if (history.length > 32) history.shift();
      }
      current = { url: target.url, language: result.language };
      const file = new URL(target.url).pathname.split('/').at(-1);
      const language = { en: 'English', 'zh-CN': '简体中文' }[result.language];
      title.textContent = language ? language + ' · ' + file : file;
      title.title = new URL(target.url).pathname;
      nav.hidden = false;
      back.disabled = !history.length;
      follow.hidden = preference === 'auto';
      body.replaceChildren(...result.page.childNodes);
      notice();
      restoreReadingPosition(body, target.position);
      if (target.anchor) jump(target.anchor);
      hydrateReadmeImages(body).catch((error) => {
        console.error('[agy-market:catalog] Document images failed', item.id, error);
      });
    }

    async function navigate(target, action) {
      const request = ++sequence;
      if (action === 'anchor') {
        body.removeAttribute('aria-busy');
        notice();
        return jump(target.anchor);
      }
      const active = () => sequence === request && dialog.open;
      body.setAttribute('aria-busy', 'true');
      notice(en ? 'Loading document…' : '正在加载文档…');
      let destination = target;
      try {
        const [result] = await Promise.all([read(target), action === 'initial' && loadPreference()]);
        if (!active()) return;
        let selected = result;
        if (action === 'initial' || action === 'auto') {
          const desired = action === 'auto' || preference === 'auto' ? lang : preference;
          const translation = result.languages.get(desired);
          if (translation && result.language !== desired) {
            destination = translation;
            try {
              selected = await read(translation);
            } catch (error) {
              if (active() && !current) show(root, result, 'initial');
              throw error;
            }
            if (!active()) return;
            if (!current) history.push({ ...root, language: result.language, page: result.page });
          }
        }
        show(destination, selected, action);
      } catch (error) {
        if (!active()) return;
        console.warn('[agy-market:catalog] Document load failed', item.id, destination.url, error);
        notice(en ? 'Could not load the document.' : '文档加载失败。', () => navigate(target, action));
        return;
      } finally {
        if (sequence === request) body.removeAttribute('aria-busy');
      }
      if (!item.id || (action !== 'auto' && action !== 'language')) return;
      const change = ++preferenceSequence;
      try {
        const saved = await languageSetting(action === 'auto' ? 'auto' : destination.language);
        if (change !== preferenceSequence || !dialog.open) return;
        preference = saved;
        if (preferenceError && status.textContent === preferenceError) status.hidden = true;
        preferenceError = '';
        follow.hidden = preference === 'auto';
      } catch (error) {
        console.error('[agy-market:catalog] README preference write failed', item.id, error);
        if (change !== preferenceSequence || !dialog.open) return;
        preferenceError = en ? 'Could not save language preference.' : '保存文档语言偏好失败。';
        if (active() || status.hidden) notice();
      }
    }

    preferenceSequence++;
    nav.hidden = true;
    body.replaceChildren();
    if (!root.url) {
      sequence++;
      body.removeAttribute('aria-busy');
      notice(en ? 'No README available.' : '此插件未提供 README。');
      return;
    }
    back.textContent = en ? '← Back' : '← 返回';
    top.textContent = en ? 'Top ↑' : '顶部 ↑';
    follow.textContent = en ? 'Follow market language' : '跟随市场语言';
    back.onclick = () => navigate(history.at(-1), 'back');
    top.onclick = () => navigate({ anchor: '' }, 'anchor');
    follow.onclick = () => navigate(root, 'auto');
    await navigate(root, 'initial');
  }
  return { open };
}
