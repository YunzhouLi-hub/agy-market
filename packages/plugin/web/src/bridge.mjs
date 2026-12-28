import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps';
import Activity from 'lucide/dist/esm/icons/activity.mjs';
import ArrowRight from 'lucide/dist/esm/icons/arrow-right.mjs';
import Bell from 'lucide/dist/esm/icons/bell.mjs';
import Check from 'lucide/dist/esm/icons/check.mjs';
import ChevronLeft from 'lucide/dist/esm/icons/chevron-left.mjs';
import ChevronRight from 'lucide/dist/esm/icons/chevron-right.mjs';
import Copy from 'lucide/dist/esm/icons/copy.mjs';
import CornerDownLeft from 'lucide/dist/esm/icons/corner-down-left.mjs';
import Cpu from 'lucide/dist/esm/icons/cpu.mjs';
import Download from 'lucide/dist/esm/icons/download.mjs';
import ExternalLink from 'lucide/dist/esm/icons/external-link.mjs';
import FolderGit2 from 'lucide/dist/esm/icons/folder-git-2.mjs';
import FolderPlus from 'lucide/dist/esm/icons/folder-plus.mjs';
import Globe from 'lucide/dist/esm/icons/globe.mjs';
import Layers from 'lucide/dist/esm/icons/layers.mjs';
import Package from 'lucide/dist/esm/icons/package.mjs';
import PackageCheck from 'lucide/dist/esm/icons/package-check.mjs';
import Palette from 'lucide/dist/esm/icons/palette.mjs';
import RefreshCw from 'lucide/dist/esm/icons/refresh-cw.mjs';
import RotateCcw from 'lucide/dist/esm/icons/rotate-ccw.mjs';
import Search from 'lucide/dist/esm/icons/search.mjs';
import Settings from 'lucide/dist/esm/icons/settings.mjs';
import Shield from 'lucide/dist/esm/icons/shield.mjs';
import ShieldAlert from 'lucide/dist/esm/icons/shield-exclamation-point.mjs';
import ShieldCheck from 'lucide/dist/esm/icons/shield-check.mjs';
import Sparkles from 'lucide/dist/esm/icons/sparkles.mjs';
import Star from 'lucide/dist/esm/icons/star.mjs';
import Store from 'lucide/dist/esm/icons/store.mjs';
import Terminal from 'lucide/dist/esm/icons/terminal.mjs';
import Trash2 from 'lucide/dist/esm/icons/trash.mjs';
import Upload from 'lucide/dist/esm/icons/upload.mjs';
import X from 'lucide/dist/esm/icons/x.mjs';
export { groupScanFindings } from './scan-review.mjs';
export { createHeadingSlugger, resolveReadmeFile } from './readme-links.mjs';
export { createReadmeView } from './readme-view.mjs';
export { createMediaCache } from './media-cache.mjs';
export { waitForInstallTask, installTaskProgress } from './install-task-client.mjs';

const ICON_MAP = {
  Activity,
  ArrowRight,
  Bell,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  CornerDownLeft,
  Cpu,
  Download,
  ExternalLink,
  FolderGit2,
  FolderPlus,
  Globe,
  Layers,
  Package,
  PackageCheck,
  Palette,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Star,
  Store,
  Terminal,
  Trash2,
  Upload,
  X
};

export function iconSvg(name, className = 'w-4 h-4') {
  const nodes = ICON_MAP[name] || Package;
  const inner = nodes
    .map(([tag, attrs]) => {
      const attrStr = Object.entries(attrs)
        .map(([k, v]) => `${k}="${String(v).replace(/"/g, '&quot;')}"`)
        .join(' ');
      return `<${tag} ${attrStr}></${tag}>`;
    })
    .join('');
  const size = className.includes('w-4') ? 16 : 14;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="${className}" aria-hidden="true">${inner}</svg>`;
}

let appInstance = null;
let connected = false;
let connectPromise = null;
let toolResultListener = null;
let toolInputListener = null;

// Enforce Antigravity's limit of at most 4 concurrent server tool calls (keep headroom at 3)
const MAX_CONCURRENT = 3;
let inFlight = 0;
let backgroundInFlight = 0;
const waitQueue = [];
const backgroundQueue = [];

function applyHostContext(_ctx) {
  // Keep obsidian dark/light glass tokens self-contained so light-host CSS vars
  // (e.g. dark --color-text-primary) never paint dark text onto black obsidian slabs.
}

function mockFallback(name) {
  if (name === 'catalog_list') {
    return {
      items: [],
      staleWarning: '独立浏览器预览模式：请在 Antigravity 中加载本插件以连接本地 MCP Server。'
    };
  }
  if (name === 'installed_list') return { items: [] };
  if (name === 'management_overview') return { available: false, tasks: [], history: [], errors: [{ component: 'host', error: '预览模式未连接 Antigravity MCP 服务。' }] };
  if (name === 'extension_annotations') return { annotations: [], groups: [] };
  if (name === 'host_management_capabilities') return { supported: false, reason: '预览模式未连接宿主', manualPath: 'Antigravity → 自定义扩展 → 已安装' };
  if (['extension_annotation_set', 'extension_backups', 'extension_rollback_prepare', 'extension_rollback_cancel', 'extension_rollback_commit', 'diagnostics_export'].includes(name)) {
    throw new Error('请在 Antigravity 中连接 AGY Market 后使用扩展管理功能。');
  }
  if (name === 'install_task_list') return { tasks: [] };
  if (name === 'updates_schedule_status') return { enabled: false, intervalHours: 6, running: false, notifications: [], unreadCount: 0 };
  if (name.startsWith('install_task_')) throw new Error('请在 Antigravity 中连接 AGY Market 后安装扩展。');
  if (name === 'market_update_status') return { status: 'unsupported' };
  if (name === 'market_update_check') return {
    status: 'unavailable', releaseUrl: 'https://github.com/YunzhouLi-hub/agy-market/releases'
  };
  if (name === 'updates_check') return {
    checkedCount: 0, updates: [], skippedUpdates: [],
    batchPlan: { concurrencyLimit: 2, safeIds: [], pausedCount: 0 }
  };
  if (name === 'snapshots_list') return { snapshots: [] };
  if (name === 'host_env_info') {
    return { platform: 'browser', nodeVersion: 'preview', agyCli: { available: false } };
  }
  if (name === 'diagnostics_info') {
    return {
      network: { cooldowns: [], memoryIconCount: 0 },
      cache: { assetFiles: 0, assetBytes: 0, maxAssetBytes: 50 * 1024 * 1024, hasCatalogCache: false, catalogCacheBytes: 0 },
      host: { platform: 'browser', nodeVersion: 'preview', agyCli: { available: false } }
    };
  }
  if (name === 'cache_clear') return { resetCircuit: true, clearedAssets: true, clearedCatalog: false };
  if (name === 'settings_get') return { proxyPrefix: '', hasGitHubToken: false, gistId: '', webdavUrl: '', webdavUser: '', language: 'zh-CN' };
  return {};
}

export async function initBridge({ version, onToolResult, onToolInput } = {}) {
  toolResultListener = onToolResult || null;
  toolInputListener = onToolInput || null;

  if (window.parent === window) {
    connected = false;
    return { mode: 'browser-preview' };
  }

  if (!connectPromise) {
    connectPromise = (async () => {
      const app = new App({ name: 'AGY Market', version }, {});
      appInstance = app;

      // Register handlers BEFORE connect() so initial tool input/result is never missed
      app.ontoolinput = (params) => {
        if (toolInputListener) toolInputListener(params);
      };
      app.ontoolresult = (result) => {
        if (toolResultListener) toolResultListener(result?.structuredContent || result);
      };
      app.onhostcontextchanged = (ctx) => {
        applyHostContext(ctx);
      };

      await app.connect();
      connected = true;
      applyHostContext(app.getHostContext());
      return { mode: 'mcp-app', capabilities: app.getHostCapabilities() };
    })();
  }

  return connectPromise;
}

function reserveSlot(background) {
  inFlight += 1;
  if (background) backgroundInFlight += 1;
}

function canRunBackground() {
  // Keep one slot for navigation and other user actions even when artwork is slow.
  return backgroundInFlight < MAX_CONCURRENT - 1;
}

async function acquireSlot(background) {
  if (inFlight < MAX_CONCURRENT && (!background || canRunBackground())) {
    reserveSlot(background);
    return;
  }
  const queue = background ? backgroundQueue : waitQueue;
  await new Promise((resolve) => queue.push(() => {
    reserveSlot(background);
    resolve();
  }));
}

function releaseSlot(background) {
  inFlight -= 1;
  if (background) backgroundInFlight -= 1;
  const next = waitQueue.shift() ?? (canRunBackground() ? backgroundQueue.shift() : undefined);
  if (next) next();
}

export async function callTool(name, args = {}, { background = false } = {}) {
  if (window.parent === window) {
    return mockFallback(name);
  }
  await initBridge({ onToolResult: toolResultListener, onToolInput: toolInputListener });
  if (!connected || !appInstance) {
    return mockFallback(name);
  }

  await acquireSlot(background);
  try {
    const res = await appInstance.callServerTool({ name, arguments: args });
    if (res?.isError) {
      const text = res.content?.find((c) => c.type === 'text')?.text || '工具调用返回错误';
      throw new Error(text);
    }
    if (res?.structuredContent !== undefined) return res.structuredContent;
    const text = res?.content?.find((c) => c.type === 'text')?.text;
    if (text) {
      try {
        return JSON.parse(text);
      } catch {
        return { text };
      }
    }
    return res || {};
  } finally {
    releaseSlot(background);
  }
}

export async function openExternalLink(url, { browserFallback = true } = {}) {
  if (!url) return;
  if (connected && appInstance && typeof appInstance.openLink === 'function') {
    const caps = appInstance.getHostCapabilities?.();
    if (caps?.openLinks !== undefined || window.parent !== window) {
      try {
        const result = await appInstance.openLink({ url });
        if (result?.isError) throw new Error('The host declined to open the link');
        return;
      } catch (error) {
        if (!browserFallback) throw error;
        console.warn('[agy-market] Unable to open link through host', error);
      }
    }
  }
  if (!browserFallback) throw new Error('The host link service is unavailable');
  window.open(url, '_blank', 'noopener,noreferrer');
}

export async function downloadJsonFile(value, filename) {
  if (typeof filename !== 'string' || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,120}\.json$/.test(filename)) {
    throw new Error('Invalid JSON download filename');
  }
  const text = JSON.stringify(value, null, 2);
  if (typeof text !== 'string') throw new Error('Invalid JSON download content');
  await initBridge({ onToolResult: toolResultListener, onToolInput: toolInputListener });
  if (!connected || !appInstance?.getHostCapabilities?.()?.downloadFile || typeof appInstance.downloadFile !== 'function') {
    throw Object.assign(new Error('The host does not support file downloads; the file cannot be saved.'), { code: 'AGY_HOST_DOWNLOAD_UNSUPPORTED' });
  }
  console.info('[agy-market:download] Requesting host download', { filename });
  const result = await appInstance.downloadFile({ contents: [{ type: 'resource', resource: {
    uri: 'file:///' + encodeURIComponent(filename), mimeType: 'application/json', text
  } }] });
  if (!result || typeof result !== 'object') throw new Error('Invalid host download response');
  if (result.isError) {
    throw Object.assign(new Error('The download was cancelled or rejected by the host.'), { code: 'AGY_HOST_DOWNLOAD_DECLINED' });
  }
  // The protocol acknowledges the request, not a local filesystem write.
  console.info('[agy-market:download] Host accepted download request', { filename });
}

export function canSendMessage() {
  if (!connected || !appInstance) return false;
  return Boolean(appInstance.getHostCapabilities?.()?.message);
}

export async function sendChatMessage(text) {
  if (!canSendMessage()) {
    return { sent: false, reason: 'no-conversation-surface' };
  }
  await appInstance.sendMessage({
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }]
  });
  return { sent: true };
}

export { classifyCatalogSection } from '../../../shared/src/index.mjs';
