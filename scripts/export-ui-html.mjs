#!/usr/bin/env node
import { groupScanFindings } from '../packages/plugin/web/src/scan-review.mjs';
import { createMediaCache } from '../packages/plugin/web/src/media-cache.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  catalogPresentation,
  classifyCatalogDomain,
  classifyCatalogSection,
  computeSectionAndDomainCounts,
  filterCatalogItems
} from '../packages/plugin/server/catalog.mjs';
import { PLUGIN_DOMAINS } from '../packages/shared/src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SRC_HTML = path.join(REPO_ROOT, 'packages', 'plugin', 'web', 'src', 'index.html');
const SRC_CSS = path.join(REPO_ROOT, 'packages', 'plugin', 'web', 'src', 'styles.css');
const SRC_BRIDGE = path.join(REPO_ROOT, 'packages', 'plugin', 'web', 'src', 'bridge.mjs');
const CATALOG_PATH = path.join(REPO_ROOT, 'packages', 'registry', 'data', 'catalog.json');
const OUT_HTML = path.join(REPO_ROOT, 'agy-market-ui-preview.html');

async function extractIconMap() {
  const bridgeSrc = await fs.readFile(SRC_BRIDGE, 'utf8');
  const iconImports = [];
  const re = /import\s+([A-Za-z0-9_]+)\s+from\s+'(lucide\/dist\/esm\/icons\/[^']+\.mjs)';/g;
  let m;
  while ((m = re.exec(bridgeSrc)) !== null) {
    iconImports.push({ name: m[1], relPath: m[2] });
  }
  const iconMap = {};
  for (const { name, relPath } of iconImports) {
    const absPath = path.join(REPO_ROOT, 'node_modules', ...relPath.split('/'));
    const mod = await import(pathToFileURL(absPath).href);
    iconMap[name] = mod.default;
  }
  return iconMap;
}

function pickDiverseSampleItems(allItems) {
  const picked = [];
  const seen = new Set();
  const add = (item) => {
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      picked.push(item);
    }
  };
  const bySec = {
    plugins: allItems.filter((i) => classifyCatalogSection(i) === 'plugins').slice(0, 32),
    themes: allItems.filter((i) => classifyCatalogSection(i) === 'themes').slice(0, 16),
    'skills-mcp': [
      ...allItems.filter((i) => classifyCatalogSection(i) === 'skills-mcp' && i.type === 'mcp').slice(0, 12),
      ...allItems.filter((i) => classifyCatalogSection(i) === 'skills-mcp' && i.type !== 'mcp').slice(0, 20)
    ]
  };
  for (const list of Object.values(bySec)) {
    for (const item of list) add(item);
  }
  return picked;
}

function buildMockBridgeScript(iconMap, sampleItems, sectionCounts, domainCounts) {
  const safeIcons = JSON.stringify(iconMap).replace(/<\/script>/gi, '<\\/script>');
  const safeSample = JSON.stringify(sampleItems.map((item) => ({ ...item, ...catalogPresentation(item) })), null, 2).replace(/<\/script>/gi, '<\\/script>');
  const safeSecCounts = JSON.stringify(sectionCounts).replace(/<\/script>/gi, '<\\/script>');
  const safeDomCounts = JSON.stringify(domainCounts).replace(/<\/script>/gi, '<\\/script>');

  return `
    window.__PREVIEW_ICONS__ = ${safeIcons};
    window.__PREVIEW_SEC_COUNTS__ = ${safeSecCounts};
    window.__PREVIEW_DOM_COUNTS__ = ${safeDomCounts};
    window.__PREVIEW_CATALOG_ITEMS__ = ${safeSample};

    window.AgyMarketBridge = (function () {
      const ICON_MAP = window.__PREVIEW_ICONS__;
      function iconSvg(name, className = 'w-4 h-4') {
        const nodes = ICON_MAP[name] || ICON_MAP.Package || [];
        const inner = nodes
          .map(([tag, attrs]) => {
            const attrStr = Object.entries(attrs)
              .map(([k, v]) => \`\${k}="\${String(v).replace(/"/g, '&quot;')}"\`)
              .join(' ');
            return \`<\${tag} \${attrStr}></\${tag}>\`;
          })
          .join('');
        return \`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="\${className}" aria-hidden="true">\${inner}</svg>\`;
      }

      const items = window.__PREVIEW_CATALOG_ITEMS__;
      const sectionCounts = window.__PREVIEW_SEC_COUNTS__;
      const domainCounts = window.__PREVIEW_DOM_COUNTS__;

      const secOf = ${classifyCatalogSection.toString()};
      function domOf(item) {
        const s = secOf(item);
        if (s === 'skills-mcp') return item.type === 'mcp' ? 'mcp' : 'skill';
        if (s === 'themes') {
          const txt = \`\${item.id} \${item.name} \${item.summary?.['zh-CN'] || ''}\`.toLowerCase();
          return txt.includes('theme') || txt.includes('主题') || txt.includes('美化') ? 'theme' : 'patch';
        }
        const txt = \`\${item.id} \${item.name} \${item.summary?.['zh-CN'] || ''} \${item.category} \${item.type}\`.toLowerCase();
        if (txt.includes('safety') || txt.includes('security') || txt.includes('audit')) return 'security';
        if (item.category === 'account-env' || txt.includes('account') || txt.includes('env')) return 'account';
        if (item.type === 'sidecar' || txt.includes('sidebar') || txt.includes('hangar') || txt.includes('studio')) return 'ui';
        if (item.category === 'monitor' || txt.includes('usage') || txt.includes('quota') || txt.includes('monitor')) return 'usage';
        return 'workflow';
      }

      const localScanItems = [
        { id: 'preview-local-skill', name: 'Release Notes', type: 'skill', provider: 'Codex', sourcePath: 'C:\\\\Users\\\\Demo\\\\.codex\\\\skills\\\\release-notes', mode: 'reference', status: 'available' },
        { id: 'preview-local-plugin', name: 'Workspace Toolkit', type: 'plugin', provider: 'Claude Code', sourcePath: 'C:\\\\Users\\\\Demo\\\\.claude\\\\plugins\\\\workspace-toolkit', mode: 'reference', status: 'available' },
        { id: 'preview-local-search', name: 'Docs Search', type: 'mcp', provider: 'Gemini CLI', sourcePath: 'C:\\\\Users\\\\Demo\\\\.gemini\\\\settings.json', mode: 'configuration', status: 'available', warning: '请核对 MCP 服务来源后再勾选。' },
        { id: 'preview-local-tasks', name: 'Task Tracker', type: 'mcp', provider: 'Claude Code', sourcePath: 'C:\\\\Users\\\\Demo\\\\.claude.json', mode: 'manual', status: 'manual', reason: '此服务需要手动设置凭据。' },
        { id: 'preview-local-browser', name: 'Browser Guides', type: 'mcp', provider: 'Gemini CLI', sourcePath: 'C:\\\\Users\\\\Demo\\\\.gemini\\\\settings.json', mode: 'configuration', status: 'connected' },
        { id: 'preview-local-notes', name: 'Notes', type: 'skill', provider: 'Codex', sourcePath: 'C:\\\\Users\\\\Demo\\\\.codex\\\\skills\\\\notes', mode: 'reference', status: 'conflict', reason: 'Antigravity 已存在同名扩展。' }
      ];

      function linkedPreviewEntry(item) {
        const configFile = item.type === 'mcp' ? 'mcp_config.json' : item.type === 'skill' ? 'skills.json' : 'plugins.json';
        const sourceLocation = '.gemini/config/' + configFile;
        return {
          id: item.id,
          installDirName: item.name,
          displayName: item.name,
          type: item.type,
          sourceLocation,
          linked: true,
          managed: false,
          hostEnabled: true,
          existsOnDisk: true,
          targetPath: item.type === 'mcp' ? 'C:\\\\Users\\\\Demo\\\\.gemini\\\\config\\\\mcp_config.json' : item.sourcePath
        };
      }

      const installedState = [
        {
          id: items[0]?.id || 'ink-q__agy-fast',
          installDirName: 'agy-fast',
          displayName: items[0]?.displayName?.['zh-CN'] || 'AGY Fast',
          type: 'plugin',
          sourceLocation: '.gemini/config/plugins',
          managed: true,
          hostEnabled: true,
          existsOnDisk: true,
          matchedCatalogId: items[0]?.id || '',
          version: '1.4.2',
          targetPath: 'C:\\\\Users\\\\Demo\\\\.gemini\\\\config\\\\plugins\\\\agy-fast'
        },
        {
          id: 'external__skill__demo-local-skill',
          installDirName: 'demo-local-skill',
          displayName: 'Demo Pre-Installed Skill',
          type: 'skill',
          sourceLocation: '.agents/skills',
          managed: false,
          hostEnabled: null,
          existsOnDisk: true,
          suggestedSource: items[2] ? {
            catalogId: items[2].id, repoUrl: items[2].repo.url,
            branch: items[2].repo.defaultBranch || 'main', subdir: items[2].repo.subdir || ''
          } : null,
          summary: '在安装 AGY Market 前已存在于本机目录的扩展，支持一键接入市场统一管理。',
          version: 'local',
          targetPath: 'C:\\\\Users\\\\Demo\\\\.agents\\\\skills\\\\demo-local-skill'
        },
        ...localScanItems.filter((item) => item.status === 'connected').map(linkedPreviewEntry)
      ];
      let settingsState = {
        proxyPrefix: '',
        routeOrder: ['proxy', 'direct', 'mirror'],
        mirrors: ['https://ghfast.top/', 'https://ghproxy.net/'],
        catalogUrl: 'https://github.com/YunzhouLi-hub/agy-market/releases/download/catalog-latest/catalog.json',
        hasGitHubToken: false,
        language: 'zh-CN',
        theme: 'dark',
        savedIds: items[0] ? [items[0].id] : []
      };
      const snapshotsState = [];
      const pendingJobs = new Map();

      function matchCatalog(args = {}) {
        const q = String(args.query || '').trim().toLowerCase();
        const sec = args.section || 'all';
        const dom = args.domain || 'all';
        const risk = args.riskHint || 'all';
        const statusFilter = args.statusFilter || 'all';
        const installedSet = new Set(Array.isArray(args.installedIds) ? args.installedIds : []);
        const updatableSet = new Set(Array.isArray(args.updatableIds) ? args.updatableIds : []);
        const idSet = Array.isArray(args.ids) ? new Set(args.ids) : null;
        let filtered = items.filter((it) => {
          if (idSet && !idSet.has(it.id)) return false;
          if (statusFilter === 'installed' && !installedSet.has(it.id)) return false;
          if (statusFilter === 'not-installed' && installedSet.has(it.id)) return false;
          if (statusFilter === 'updatable' && !updatableSet.has(it.id)) return false;
          if (sec !== 'all' && secOf(it) !== sec) return false;
          if (dom !== 'all' && domOf(it) !== dom) return false;
          if (risk !== 'all' && (it.riskHint || 'medium') !== risk) return false;
          if (q) {
            const hay = \`\${it.id} \${it.name} \${it.displayName?.['zh-CN'] || ''} \${it.summary?.['zh-CN'] || ''} \${it.repo?.owner || ''}\`.toLowerCase();
            if (!hay.includes(q)) return false;
          }
          return true;
        });
        if (args.sort === 'stars') filtered = filtered.slice().sort((a, b) => (b.stats?.stars || 0) - (a.stats?.stars || 0));
        const pageSize = Math.max(1, Number(args.pageSize || 20));
        const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
        const page = Math.min(Math.max(1, Number(args.page || 1)), totalPages);
        return {
          items: filtered.slice((page - 1) * pageSize, page * pageSize),
          totalCount: sectionCounts.all || items.length,
          filteredCount: filtered.length,
          page,
          pageSize,
          totalPages,
          sectionCounts,
          pluginDomains: ${JSON.stringify(PLUGIN_DOMAINS)},
          domainCounts,
          source: 'preview-seed',
          syncedAt: new Date().toISOString(),
          staleWarning: ''
        };
      }

      return {
        groupScanFindings: ${groupScanFindings.toString()},
        createMediaCache: ${createMediaCache.toString()},
        classifyCatalogSection: secOf,
        iconSvg,
        initBridge: async () => ({ mode: 'standalone-html-preview' }),
        openExternalLink: (url) => { if (url) window.open(url, '_blank', 'noopener,noreferrer'); },
        canSendMessage: () => false,
        sendChatMessage: async () => ({ sent: false }),
        callTool: async (name, args = {}) => {
          if (name === 'host_env_info') return { platform: 'windows', nodeVersion: 'v24.15.0', agyCli: { available: true } };
          if (name === 'catalog_list') return args.metadataId ? { metadata: null } : matchCatalog(args);
          if (name === 'asset_proxy' && window.__PREVIEW_CATALOG_ITEMS__.some((item) => item.screenshots?.includes(args.url))) {
            const response = await fetch(args.url, { signal: AbortSignal.timeout(8000) });
            if (!response.ok) throw new Error('Screenshot HTTP ' + response.status);
            const blob = await response.blob();
            if (blob.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'].includes(blob.type)) {
              throw new Error('Unsupported preview screenshot');
            }
            const dataUri = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(reader.error);
              reader.readAsDataURL(blob);
            });
            return { dataUri };
          }
          if (name === 'catalog_readme') {
            return {
              markdown: [
                '<div align="center">',
                '<picture>',
                '  <source media="(prefers-color-scheme: dark)" srcset="https://img.shields.io/badge/AGY-Market-emerald" />',
                '  <img src="assets/logo.svg" alt="AGY Preview Logo" width="76" />',
                '</picture>',
                '',
                '### Extension README Preview',
                'Supports **GFM Tables**, nested badges, \`<details>\` panels & safe relative links.',
                '',
                '[![version](https://img.shields.io/badge/version-v1.0.0-orange)](CHANGELOG.md) [![license][license-shield]][license-url]',
                '</div>',
                '',
                '## Capabilities',
                '- Fast offline catalog browsing',
                '1. Multi-route mirror acceleration',
                '2. Pre-install static security scan',
                '',
                '| Feature | Status |',
                '| :--- | :--- |',
                '| Zero Token Index<br><sub>21,400+ Indexed</sub> | Ready |',
                '| Lossless Snapshot | Supported |',
                '',
                '<details><summary>Usage Notes</summary>',
                '',
                'Run \`npx @agy-market/cli\` or click **Scan & Install**.',
                '',
                '</details>',
                '',
                '\`\`\`html',
                '<div class="kept-literal">Code block preserved literally</div>',
                '\`\`\`',
                '',
                '[license-shield]: https://img.shields.io/badge/license-MIT-blue',
                '[license-url]: https://github.com/YunzhouLi-hub/agy-market/blob/main/LICENSE'
              ].join('\\n')
            };
          }
          if (name === 'installed_list') return { items: installedState.slice(), warnings: [] };
          if (name === 'scan_local_extensions') {
            return { items: localScanItems.map((item) => ({ ...item })), warnings: [] };
          }
          if (name === 'connect_local_extensions') {
            if (args.confirmed !== true || !Array.isArray(args.ids) || !args.ids.length) {
              throw new Error('请选择扩展并确认接入 Antigravity 全局。');
            }
            const outcomes = [...new Set(args.ids)].map((id) => {
              const item = localScanItems.find((candidate) => candidate.id === id);
              if (item?.status !== 'available') {
                return { id, name: item?.name || id, status: 'skipped', reason: item?.reason || '此项目当前不可接入。' };
              }
              installedState.push(linkedPreviewEntry(item));
              item.status = 'connected';
              return { id, name: item.name, status: 'connected' };
            });
            return { items: outcomes, connectedCount: outcomes.filter((item) => item.status === 'connected').length };
          }
          if (name === 'adopt_installed') {
            const idSet = Array.isArray(args.ids) && args.ids.length > 0 ? new Set(args.ids) : null;
            if (args.confirmedSource) {
              const entry = installedState.find((item) => idSet?.has(item.id) && item.managed);
              if (!entry?.suggestedSource || Object.entries(entry.suggestedSource).some(([key, value]) => args.confirmedSource[key] !== value)) {
                throw new Error('更新来源已变更或不可确认');
              }
              entry.source = { ...entry.suggestedSource, binding: 'confirmed' };
              entry.matchedCatalogId = entry.source.catalogId;
              entry.matchedRepoUrl = entry.source.repoUrl;
              entry.suggestedSource = null;
              entry.needsSourceConfirmation = false;
              return { confirmed: true, id: entry.id };
            }
            let count = 0;
            for (const entry of installedState) {
              if (!entry.managed && !entry.linked && (args.adoptAll || (idSet && idSet.has(entry.id)))) {
                entry.managed = true;
                entry.needsSourceConfirmation = true;
                count += 1;
              }
            }
            return { adoptedCount: count, skippedCount: 0, recordsCount: installedState.filter((e) => e.managed).length };
          }
          if (name === 'settings_get') return { ...settingsState };
          if (name === 'settings_set') {
            const { githubToken, ...patch } = args;
            settingsState = { ...settingsState, ...patch };
            if (githubToken !== undefined) settingsState.hasGitHubToken = Boolean(githubToken);
            return { ...settingsState };
          }
          if (name === 'snapshots_list') return { snapshots: snapshotsState.slice() };
          if (name === 'market_update_status') return { status: 'unsupported' };
          if (name === 'market_update_check') return {
            status: 'unavailable', releaseUrl: 'https://github.com/YunzhouLi-hub/agy-market/releases'
          };
          if (name === 'install_prepare') {
            const found = items.find((i) => i.id === args.source) || { id: args.source, name: 'plugin', type: 'plugin', riskHint: 'medium' };
            const inst = installedState.find((i) => i.id === found.id || i.matchedCatalogId === found.id);
            const jobId = 'job-' + Date.now();
            pendingJobs.set(jobId, found);
            const riskLevel = found.riskHint || 'low';
            const findings = riskLevel === 'high' ? [{
              ruleId: 'POLICY_PATCH', kind: 'policy', category: '补丁类安装需确认', severity: 'high', file: '', line: 0,
              explanation: '此示例展示安装补丁时需要确认的风险。',
              action: '核对实际补丁的修改目标，再决定是否创建快照。'
            }] : riskLevel === 'medium' ? [{
              ruleId: 'CAP_MCP_CMD', kind: 'capability', category: '本地进程启动', severity: 'medium', file: 'mcp_config.json', line: 0,
              explanation: '此示例展示了一个本地 MCP 启动声明。',
              action: '在实际体检中核对命令和参数。'
            }] : [];
            const capabilities = riskLevel === 'medium' ? {
              mcpServers: [{ file: 'mcp_config.json', name: 'preview', command: 'node', args: ['server.mjs'] }]
            } : {};
            return {
              jobId,
              installDirName: found.name,
              targetPath: 'C:\\\\Users\\\\Demo\\\\.gemini\\\\config\\\\plugins\\\\' + found.name,
              detectedType: found.type || 'plugin',
              hasUnmanagedConflict: false,
              updateComparison: {
                isAlreadyInstalled: Boolean(inst),
                status: inst ? 'update-available' : 'new-install',
                currentVersion: inst?.version || '',
                currentCommitSha: inst ? 'a1b2c3d4' : '',
                targetVersion: found.latest?.version || '1.0.0',
                targetCommitSha: 'e5f6a7b8',
                publishedAt: found.latest?.publishedAt || '',
                whatChanged: inst ? { source: 'commits', title: '最近 2 条提交', summary: '- e5f6a7b feat: improve performance\\n- 9c8d7e6 fix: edge case' } : { source: 'none', title: '', summary: '' }
              },
              scanReport: { simulated: true, riskLevel, requiresExplicitRiskAck: riskLevel === 'high', fileCount: 12, findings, capabilities }
            };
          }
          if (name === 'install_commit') {
            const found = pendingJobs.get(args.jobId);
            pendingJobs.delete(args.jobId);
            return { activationGuide: { message: '预览模式已模拟完成安装。' } };
          }
          if (name === 'updates_check') return { checkedCount: installedState.filter((item) => !item.linked).length, updates: [] };
          if (name === 'diagnostics_info') {
            return {
              network: { cooldowns: [], memoryIconCount: 12 },
              cache: { assetFiles: 12, assetBytes: 184320, maxAssetBytes: 50 * 1024 * 1024, hasCatalogCache: false, catalogCacheBytes: 0 },
              host: { platform: 'windows', nodeVersion: 'v24.15.0', agyCli: { available: false } }
            };
          }
          if (name === 'cache_clear') return { resetCircuit: true, clearedAssets: Boolean(args.assets), clearedCatalog: Boolean(args.catalog) };
          if (name === 'backup_export') {
            const backupItems = installedState.filter((item) => !item.linked);
            return {
              schemaVersion: '1.0.0',
              exportedAt: new Date().toISOString(),
              itemCount: backupItems.length,
              items: backupItems.map((i) => ({ id: i.id, installDirName: i.installDirName, type: i.type, repoUrl: i.matchedRepoUrl || '', branch: 'main', subdir: '', commitSha: '', version: i.version || '' })),
              preferences: { savedIds: settingsState.savedIds || [], activeThemeId: '', proxyPrefix: '', mirrors: [], routeOrder: ['proxy', 'direct', 'mirror'] }
            };
          }
          if (name === 'backup_import_dry_run') {
            const itemsList = Array.isArray(args.manifest?.items) ? args.manifest.items : [];
            return { toInstall: itemsList, toUpdate: [], skipped: [], hasPreferences: Boolean(args.manifest?.preferences) };
          }
          if (name === 'backup_apply_preferences') return { applied: true, settings: settingsState };
          if (name === 'item_icon_proxy') {
            const label = String(args.repoName || args.id || 'AGY').replace(/[^a-zA-Z0-9]/g, '').slice(0, 2).toUpperCase() || 'AG';
            const hue = [...String(args.id || label)].reduce((a, ch) => a + ch.charCodeAt(0), 0) % 360;
            const svg = \`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="hsl(\${hue},72%,48%)"/><stop offset="100%" stop-color="hsl(\${(hue+38)%360},76%,34%)"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="#fff" font-family="system-ui,sans-serif" font-weight="700" font-size="24">\${label}</text></svg>\`;
            return { dataUri: 'data:image/svg+xml;base64,' + btoa(svg) };
          }
          return {};
        }
      };
    })();
  `;
}

async function run() {
  const [srcHtml, rawCss, iconMap, catalogRaw] = await Promise.all([
    fs.readFile(SRC_HTML, 'utf8'),
    fs.readFile(SRC_CSS, 'utf8'),
    extractIconMap(),
    fs.readFile(CATALOG_PATH, 'utf8')
  ]);

  const catalog = JSON.parse(catalogRaw);
  const allItems = catalog.items || [];
  const { sectionCounts, domainCounts } = computeSectionAndDomainCounts(allItems);
  const sampleItems = pickDiverseSampleItems(allItems);
  const mockBridgeJs = buildMockBridgeScript(iconMap, sampleItems, sectionCounts, domainCounts);

  new Function(mockBridgeJs);
  const safeCss = rawCss.replace(/<\/style>/gi, '<\\/style>');
  const html = srcHtml
    .replace('<!-- AGY_STYLE_BUNDLE -->', () => `<style id="obsidian-glass-theme">\n${safeCss}\n  </style>`)
    .replace('<!-- AGY_BRIDGE_BUNDLE -->', () => `<script id="preview-mock-bridge">\n${mockBridgeJs}\n  </script>`);

  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    new Function(m[1]);
  }
  await fs.writeFile(OUT_HTML, html, 'utf8');
  const stat = await fs.stat(OUT_HTML);
  console.log(`[export-ui-html] Wrote ${OUT_HTML} (${(stat.size / 1024).toFixed(1)} KiB, ${sampleItems.length} sample items)`);
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
