import fs from 'node:fs/promises';
import { backupRestore } from './backup-restore.mjs';
import { clearPages, pageContext, restorePage, savePage } from './catalog-page.mjs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { probeAgyCli } from './agy-bridge.mjs';
import { PLUGIN_DOMAINS } from '../../shared/src/index.mjs';
import {
  applyBackupPreferences,
  createPatchSnapshot,
  dryRunImportManifest,
  exportBackupManifest,
  listPatchSnapshots,
  pullBackupFromGist,
  pullBackupFromWebDav,
  recordPostPatchHashes,
  restorePatchSnapshot,
  syncBackupToGist,
  syncBackupToWebDav
} from './backup.mjs';
import {
  catalogIntakePresentation,
  catalogPresentation,
  cachedCatalogPreviews,
  clearReadmeCache,
  fetchReadme,
  filterCatalogItems,
  searchCatalogSnapshot,
  getCatalog,
  getCatalogRepositoryMetadata,
  invalidateCatalogMemoryCache
} from './catalog.mjs';
import {
  adoptInstalledExtensions,
  installCancel,
  installCommit,
  installPrepare,
  uninstallItem
} from './installer.mjs';
import { connectLocalExtensions, listAntigravityExtensions, scanLocalExtensions } from './local-extensions.mjs';
import {
  startInstallTask, getInstallTask, listInstallTasks, cancelInstallTask, retryInstallTask, commitInstallTask,
  initializeInstallTasks, shutdownInstallTasks, getProtectedInstallJobIds, dismissInstallTasks, TASK_HISTORY_LIMIT
} from './install-tasks.mjs';
import { cancelMarketSelfUpdate, getMarketUpdateStatus, stageMarketSelfUpdate } from './market-self-update.mjs';
import { installAutomaticRelease, startMarketReleaseScheduler } from './market-release-scheduler.mjs';
import { listExtensionBackups, deleteExtensionBackup, reconcileExtensionBackup, prepareExtensionRollback, cancelExtensionRollback, commitExtensionRollback } from './extension-history.mjs';
import {
  getManagementOverview, getExtensionAnnotations, setExtensionAnnotation, changeExtensionGroup,
  buildDiagnosticReport, getHostManagementCapabilities
} from './management.mjs';
import {
  clearMarketCaches,
  enforceAssetCacheLimit,
  getNetworkDiagnostics,
  proxyAssetAsDataUri,
  resetNetworkRoutes,
  resolveItemIconDataUri
} from './network.mjs';
import { parseWebDavUrl } from './outbound.mjs';
import { accessReadmePreference, atomicWriteJson, cleanupStaleTmpDirs, DEFAULT_SETTINGS, getMarketPaths, loadSettings, publicSettings, README_LANGUAGES, readJsonSafe, saveSettings, UPDATE_CHECK_INTERVAL_HOURS } from './state.mjs';
import { checkOfficialMarketRelease, planBatchUpdates } from './updater.mjs';
import { setUpdateSkipped } from './update-policy.mjs';
import {
  acknowledgeUpdateNotifications, checkUpdatesWithSchedule, getUpdateScheduleStatus,
  refreshUpdateSchedule, startUpdateScheduler, stopUpdateScheduler
} from './update-scheduler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Capture the loaded package version once; an in-place update must not make an
// old runtime claim it is already running the newly written package.
const RUNTIME_VERSION = JSON.parse(await fs.readFile(new URL('../plugin.json', import.meta.url), 'utf8')).version;
if (typeof RUNTIME_VERSION !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(RUNTIME_VERSION)) {
  throw new Error('AGY Market runtime manifest has no valid version');
}
const APP_HTML_PATH = process.env.AGY_MARKET_APP_HTML
  ? path.resolve(process.env.AGY_MARKET_APP_HTML)
  : path.resolve(__dirname, '../web/dist/app.html');
const MARKET_VERSION = RUNTIME_VERSION;
const UI_RESOURCE_URI = 'ui://market/v' + MARKET_VERSION + '/app.html';
const MARKET_UI_URI_PATTERN = /^ui:\/\/market\/(?:v\d+\.\d+\.\d+\/)?app\.html$/;
const MARKET_PAGES = ['plugins', 'themes', 'skills-mcp', 'installed', 'saved', 'updates', 'settings'];
const MARKET_CATEGORIES = new Set([...PLUGIN_DOMAINS.map(({ id }) => id), 'theme', 'patch', 'skill', 'mcp']);
let pendingViewWrite;

function validateMarketView(view) {
  const { page, category, pageNumber } = view || {};
  if (!MARKET_PAGES.includes(page) || !MARKET_CATEGORIES.has(category) ||
      !Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > 10000) {
    throw new Error('Invalid AGY Market navigation state');
  }
  const result = { page, category, pageNumber };
  if (view.pageSize !== undefined) {
    if (![20, 50, 100].includes(view.pageSize) || !Number.isSafeInteger(view.scrollTop) ||
        view.scrollTop < 0 || view.scrollTop > 1000000) throw new Error('Invalid market viewport');
    Object.assign(result, { pageSize: view.pageSize, scrollTop: view.scrollTop });
    if (view.gridOffset !== undefined) {
      if (!Number.isInteger(view.gridOffset) || Math.abs(view.gridOffset) > 10000) throw new Error('Invalid grid offset');
      result.gridOffset = view.gridOffset;
    }
    if (view.snapshotId !== undefined) {
      if (typeof view.snapshotId !== 'string' || !/^[a-f0-9]{64}$/.test(view.snapshotId)) throw new Error('Invalid page identifier');
      result.snapshotId = view.snapshotId;
      if (view.layout !== undefined) {
        if (!Array.isArray(view.layout) || view.layout.length > view.pageSize ||
            !view.layout.every(row => Array.isArray(row) && row.length === 3 &&
              row.every(n => Number.isInteger(n) && n >= 0 && n <= 10000))) throw new Error('Invalid card layout');
        result.layout = view.layout;
      }
    }
  }
  return result;
}

async function readRunningMarketUi() {
  const html = await fs.readFile(APP_HTML_PATH, 'utf8');
  const marker = /<meta name="agy-market-version" content="([^"]+)"\s*\/?>/.exec(html)?.[1];
  if (marker !== MARKET_VERSION) {
    console.error('[agy-market:mcp] Page bundle version mismatch', { running: MARKET_VERSION, page: marker });
    throw new Error('AGY Market page bundle does not match the running version');
  }
  return html;
}

export const TOOL_DEFINITIONS = [
  {
    name: 'open_market',
    title: 'AGY Market',
    description: '打开 AGY Market 社区插件市场（支持左侧全屏与右侧辅助栏）',
    inputSchema: {
      type: 'object',
      properties: {
        tab: { type: 'string', enum: ['discover', 'installed', 'updates', 'settings'] },
        query: { type: 'string' },
        category: { type: 'string' }
      }
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
        visibility: ['model', 'app']
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'AGY Market' },
          { type: 'global', title: 'AGY Market' }
        ]
      }
    }
  },
  {
    name: 'market_view_state',
    description: '保存或恢复本机市场页面位置或插件文档语言（App-only）',
    inputSchema: {
      type: 'object',
      properties: {
        restorePage: { type: 'boolean' },
        readmePreference: {
          type: 'object',
          required: ['id'],
          properties: {
            id: { type: 'string', minLength: 1, maxLength: 512 },
            language: { type: 'string', enum: README_LANGUAGES }
          }
        },
        view: {
          type: 'object',
          required: ['page', 'category', 'pageNumber'],
          properties: {
            page: { type: 'string', enum: MARKET_PAGES },
            category: { type: 'string', enum: [...MARKET_CATEGORIES] },
            pageNumber: { type: 'integer', minimum: 1, maximum: 10000 },
            pageSize: { type: 'integer', enum: [20, 50, 100] },
            scrollTop: { type: 'integer', minimum: 0, maximum: 1000000 },
            gridOffset: { type: 'integer', minimum: -10000, maximum: 10000 },
            snapshotId: { type: 'string', maxLength: 64 },
            layout: { type: 'array', maxItems: 100, items: { type: 'array', maxItems: 3, items: { type: 'integer' } } }
          }
        }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'search_catalog_for_agent',
    title: 'Search Community Plugins',
    description: '按关键词搜索 Antigravity 社区插件目录并返回精简候选与内联推荐卡片（仅在用户主动找插件时调用）',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        category: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 8 }
      }
    },
    _meta: {
      ui: {
        resourceUri: UI_RESOURCE_URI,
        visibility: ['model', 'app']
      }
    }
  },
  {
    name: 'host_env_info',
    description: '读取本机平台与 agy CLI 可用性（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'catalog_list',
    description: '获取社区插件目录（App-only，不消耗模型 Token，支持服务端分页）',
    inputSchema: {
      type: 'object',
      properties: {
        forceRefresh: { type: 'boolean' },
        refreshIfStale: { type: 'boolean' },
        rememberPage: { type: 'boolean' },
        metadataId: { type: 'string', maxLength: 250, description: 'Fetch current GitHub Stars and release tag for one catalog item' },
        query: { type: 'string' },
        section: { type: 'string' },
        domain: { type: 'string' },
        category: { type: 'string' },
        type: { type: 'string' },
        platform: { type: 'string' },
        riskHint: { type: 'string' },
        statusFilter: { type: 'string', enum: ['all', 'installed', 'not-installed', 'updatable'] },
        verifiedOnly: { type: 'boolean' },
        groupByRepo: { type: 'boolean' },
        repository: { type: 'string' },
        installedIds: { type: 'array', items: { type: 'string' } },
        updatableIds: { type: 'array', items: { type: 'string' } },
        sort: { type: 'string' },
        ids: { type: 'array', items: { type: 'string' } },
        page: { type: 'number' },
        pageSize: { type: 'number' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'catalog_preview_images',
    description: '从目录条目的仓库 README 提取预览图（App-only）',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', maxLength: 250 }, forceRefresh: { type: 'boolean' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'catalog_readme',
    description: '拉取并清洗插件 README（App-only）',
    inputSchema: {
      type: 'object',
      required: ['readmeUrl'],
      properties: { readmeUrl: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'asset_proxy',
    description: '代理并缓存外部图片为 Data URI（App-only）',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string' }, forceRefresh: { type: 'boolean' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'item_icon_proxy',
    description: '解析并代理插件真实图标（本地图标/仓库清单/README徽标/作者头像）为 CSP 安全的 Data URI（App-only）',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        iconUrl: { type: 'string' },
        forceRefresh: { type: 'boolean' },
        repoOwner: { type: 'string' },
        repoName: { type: 'string' },
        branch: { type: 'string' },
        subdir: { type: 'string' },
        readmeUrl: { type: 'string' },
        localIconPath: { type: 'string' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'installed_list',
    description: '只读盘点已接入 Antigravity 全局的插件、Skills 和 MCP（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'scan_local_extensions',
    description: '只读扫描其他本机 Agent 的插件、Skills 和 MCP，并检查是否能接入 Antigravity 全局（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'connect_local_extensions',
    description: '确认后接入已扫描的本机扩展，写入 Antigravity 全局引用或 MCP 配置（App-only）',
    inputSchema: {
      type: 'object',
      required: ['ids', 'confirmed'],
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        confirmed: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'adopt_installed',
    description: '将本机已安装但未纳管的扩展接入 AGY Market 统一管理（App-only，只写入市场状态索引与体检结果，不改客户端配置）',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        adoptAll: { type: 'boolean' },
        confirmedSources: { type: 'array', minItems: 1, maxItems: 500, items: {
          type: 'object', required: ['id', 'installationFingerprint', 'catalogId', 'repoUrl', 'branch', 'subdir'],
          properties: { id: { type: 'string' }, installationFingerprint: { type: 'string' },
            catalogId: { type: 'string' }, repoUrl: { type: 'string' }, branch: { type: 'string' }, subdir: { type: 'string' } }
        } },
        confirmedSource: {
          type: 'object',
          required: ['catalogId', 'repoUrl', 'branch', 'subdir', 'installationFingerprint'],
          properties: {
            installationFingerprint: { type: 'string' },
            catalogId: { type: 'string' },
            repoUrl: { type: 'string' },
            branch: { type: 'string' },
            subdir: { type: 'string' }
          }
        }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_task_start',
    description: '先记录安装任务，再下载和扫描扩展（App-only）',
    inputSchema: { type: 'object', required: ['source'], properties: {
      source: { type: 'string' }, expectedUpdateTarget: { type: 'string' }, checkForUpdate: { type: 'boolean' },
      restoreTarget: { type: 'object' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  ...[
    ['management_overview', '读取任务中心、更新历史与管理能力'],
    ['extension_annotations', '读取扩展分组和个人备注'],
    ['host_management_capabilities', '读取当前连接可用的宿主管理能力'],
    ['diagnostics_export', '生成脱敏诊断报告，不向外部发送']
  ].map(([name, description]) => ({
    name, description: description + '（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  })),
  {
    name: 'extension_annotation_set',
    description: '保存市场内的扩展分组与个人备注（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'group', 'note'], properties: {
      id: { type: 'string', minLength: 1, maxLength: 512 },
      group: { type: 'string', maxLength: 64 }, note: { type: 'string', maxLength: 2000 }, requireExistingGroup: { type: 'boolean' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_group_change',
    description: '新建、重命名或删除市场内的个人分组（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['action', 'name'], properties: {
      action: { type: 'string', enum: ['create', 'rename', 'delete'] },
      name: { type: 'string', minLength: 1, maxLength: 64 }, newName: { type: 'string', minLength: 1, maxLength: 64 }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_backups',
    description: '列出指定扩展的版本备份与可回退状态（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id'], properties: { id: { type: 'string' } } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_backup_delete',
    description: '确认后删除一个已归档的扩展备份（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'backupId', 'confirmDelete'], properties: {
      id: { type: 'string' }, backupId: { type: 'string' }, confirmDelete: { type: 'boolean', const: true }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_backup_reconcile',
    description: '核对已落盘程序并结束已提交的待归档扩展事务（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'backupId'], properties: {
      id: { type: 'string' }, backupId: { type: 'string' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_rollback_prepare',
    description: '核验备份并生成保留本地文件的回退预览（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'backupId'], properties: {
      id: { type: 'string' }, backupId: { type: 'string' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_rollback_cancel',
    description: '取消未提交的回退预览，仅清理对应预览暂存目录（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['id', 'backupId', 'rollbackId'], properties: {
      id: { type: 'string' }, backupId: { type: 'string' }, rollbackId: { type: 'string' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'extension_rollback_commit',
    description: '确认回退预览后事务性恢复旧版，保留当前数据（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['rollbackId', 'acceptRollbackReview'], properties: {
      rollbackId: { type: 'string' }, acceptRollbackReview: { type: 'boolean', const: true }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  ...['status', 'cancel', 'retry'].map((action) => ({
    name: 'install_task_' + action,
    description: ({ status: '读取安装进度及结果', cancel: '停止下载并取消待确认任务', retry: '创建新任务重新扫描' })[action] + '（App-only）',
    inputSchema: { type: 'object', required: ['taskId'], properties: { taskId: { type: 'string' } } },
    _meta: { ui: { visibility: ['app'] } }
  })),
  {
    name: 'install_task_list',
    description: '读取可恢复的安装任务和最近结果（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_task_dismiss',
    description: '清除失败或中断的安装提醒，或从操作记录中移除已结束的安装任务（App-only）',
    inputSchema: { type: 'object', additionalProperties: false, required: ['taskIds'], properties: {
      scope: { type: 'string', enum: ['notifications', 'history'] },
      taskIds: { type: 'array', minItems: 1, maxItems: TASK_HISTORY_LIMIT, uniqueItems: true, items: { type: 'string' } }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_task_commit',
    description: '确认体检后在后台落盘安装，返回可查询任务（App-only）',
    inputSchema: { type: 'object', required: ['taskId'], properties: {
      taskId: { type: 'string' }, acceptRisk: { type: 'boolean' }, acceptCoverageReview: { type: 'boolean' },
      acceptUpdateReview: { type: 'boolean' }, conflictPolicy: { type: 'string', enum: ['abort', 'backup-and-overwrite'] },
      snapshotPaths: { type: 'array', items: { type: 'string' } }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_prepare',
    description: '下载扩展并执行静态安全扫描，AGY Market 官方仓库地址用于检查正式版本（App-only）',
    inputSchema: {
      type: 'object',
      required: ['source'],
      properties: {
        source: { type: 'string' },
        expectedUpdateTarget: { type: 'string' },
        checkForUpdate: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_commit',
    description: '用户确认安全扫描报告后原子落盘安装（App-only）',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: {
        jobId: { type: 'string' },
        acceptRisk: { type: 'boolean' },
        acceptUpdateReview: { type: 'boolean', description: '用户已在安全体检中确认本次更新变更' },
        conflictPolicy: { type: 'string', enum: ['abort', 'backup-and-overwrite'] },
        snapshotPaths: { type: 'array', items: { type: 'string' } },
        acceptCoverageReview: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'install_cancel',
    description: '取消待确认安装并清理临时目录（App-only）',
    inputSchema: {
      type: 'object',
      required: ['jobId'],
      properties: { jobId: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'uninstall_item',
    description: '卸载由市场纳管的扩展（App-only）',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        restoreSnapshot: { type: 'boolean' },
        forceRestore: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'market_update_check',
    description: '检查 AGY Market 自身的官方正式版（App-only）',
    inputSchema: { type: 'object', properties: { automatic: { type: 'boolean' } } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'market_update_status',
    description: '查询 AGY Market 自身更新的安装状态和当前页面版本（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'market_update_ui',
    description: '读取当前运行版本的 AGY Market 页面（App-only）',
    inputSchema: {
      type: 'object',
      properties: { version: { type: 'string' }, jobId: { type: 'string' } },
      anyOf: [{ required: ['version'] }, { required: ['jobId'] }]
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'market_update_stage',
    description: '下载并校验 AGY Market 官方包，服务退出后安装（App-only）',
    inputSchema: {
      type: 'object',
      properties: { expectedVersion: { type: 'string' }, automatic: { type: 'boolean' } },
      required: ['expectedVersion']
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'market_update_cancel',
    description: '取消 AGY Market 自身更新的下载或待重启安装（App-only）',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'updates_check',
    description: '检查已装社区扩展的可用更新并返回批量更新计划（App-only）',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' } },
        includeChangelog: { type: 'boolean' },
        refreshCatalog: { type: 'boolean' },
        automatic: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'updates_schedule_status',
    description: '读取后台扩展更新检查时间、结果和持久提醒，不发起网络检查（App-only）',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'updates_acknowledge',
    description: '将指定安装与目标版本的扩展更新提醒标为已读（App-only）',
    inputSchema: {
      type: 'object', required: ['keys'], additionalProperties: false,
      properties: { keys: { type: 'array', maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 2000 } } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'updates_set_skipped',
    description: '跳过或恢复指定版本的扩展更新（App-only）',
    inputSchema: {
      type: 'object', required: ['id', 'targetKey', 'skip'],
      properties: { id: { type: 'string' }, targetKey: { type: 'string' }, skip: { type: 'boolean' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'updates_batch_plan',
    description: '编排批量更新队列并自动隔离风险上升项（App-only）',
    inputSchema: {
      type: 'object',
      required: ['updates'],
      properties: { updates: { type: 'array', items: { type: 'object' } } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_export',
    description: '导出已安装插件清单（App-only）',
    inputSchema: { type: 'object', properties: { summaryOnly: { type: 'boolean' } } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_import_dry_run',
    description: '对备份清单执行导入差异预览（App-only）',
    inputSchema: {
      type: 'object',
      required: ['manifest'],
      properties: { manifest: { type: 'object' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_gist_push',
    description: '将已安装清单同步至 GitHub Private Gist（App-only）',
    inputSchema: {
      type: 'object',
      properties: { expectedRevision: { type: 'integer', minimum: 0 }, gistId: { type: 'string' }, token: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_gist_pull',
    description: '从 GitHub Gist 拉取备份清单并执行 Dry-Run 预览（App-only）',
    inputSchema: {
      type: 'object',
      required: ['gistId'],
      properties: { gistId: { type: 'string' }, token: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_webdav_push',
    description: '将已安装清单上传至 WebDAV（App-only）',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string' }, username: { type: 'string' }, password: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_webdav_pull',
    description: '从 WebDAV 拉取备份清单并执行 Dry-Run 预览（App-only）',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string' }, username: { type: 'string' }, password: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'snapshots_list',
    description: '列出所有高危补丁安装前快照（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'snapshot_create',
    description: '为指定的本机文件创建补丁前快照（App-only）',
    inputSchema: {
      type: 'object',
      required: ['pluginId', 'paths'],
      properties: {
        pluginId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'snapshot_restore',
    description: '还原高危补丁安装前快照（App-only）',
    inputSchema: {
      type: 'object',
      required: ['snapshotId'],
      properties: {
        snapshotId: { type: 'string' },
        force: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'snapshot_record_post_patch',
    description: '打补丁后记录目标文件新 SHA-256 以便还原时检测客户端升级（App-only）',
    inputSchema: {
      type: 'object',
      required: ['snapshotId'],
      properties: { snapshotId: { type: 'string' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'settings_get',
    description: '读取市场本地配置（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'settings_set',
    description: '保存市场本地配置（App-only）',
    inputSchema: {
      type: 'object',
      properties: {
        proxyPrefix: { type: 'string' },
        mirrors: { type: 'array', items: { type: 'string' } },
        catalogUrl: { type: 'string' },
        language: { type: 'string', enum: ['zh-CN', 'en'] },
        theme: { type: 'string', enum: ['dark', 'light'] },
        savedIds: { type: 'array', items: { type: 'string' } },
        expectedRevision: { type: 'integer', minimum: 0 },
        expectedFieldRevisions: { type: 'object', additionalProperties: { type: 'integer', minimum: 0 } },
        favoriteChange: { type: 'object', properties: {
          add: { type: 'array', items: { type: 'string' } },
          remove: { type: 'array', items: { type: 'string' } }
        }, additionalProperties: false },
        activeThemeId: { type: 'string' },
        blockInstallScripts: { type: 'boolean' },
        autoCheckUpdates: { type: 'boolean' },
        updateCheckIntervalHours: { type: 'integer', enum: UPDATE_CHECK_INTERVAL_HOURS },
        autoInstallMarketUpdates: { type: 'boolean' },
        backupRetentionCount: { type: 'integer', minimum: 1, maximum: 20 },
        assetCacheMiB: { type: 'integer', minimum: 50, maximum: 2048 },
        routeOrder: { type: 'array', items: { type: 'string' } },
        githubToken: { type: 'string' },
        gistId: { type: 'string' },
        webdavUrl: { type: 'string' },
        webdavUser: { type: 'string' },
        resetDefaults: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_apply_preferences',
    description: '将备份清单中的收藏列表与加速配置应用到本机设置（App-only）',
    inputSchema: {
      type: 'object',
      required: ['manifest'],
      properties: { manifest: { type: 'object' } }
    },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'backup_restore',
    description: '创建、读取和继续持久化备份恢复队列，不自动确认风险（App-only）',
    inputSchema: { type: 'object', properties: {
      action: { type: 'string', enum: ['create', 'status', 'next', 'retry', 'cancel'] },
      manifest: { type: 'object' }, id: { type: 'string' }
    } },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'diagnostics_info',
    description: '获取镜像熔断冷却状态与本地缓存占用统计（App-only）',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } }
  },
  {
    name: 'cache_clear',
    description: '清理本机图标/目录缓存并重置网络源熔断状态（App-only）',
    inputSchema: {
      type: 'object',
      properties: {
        assets: { type: 'boolean' },
        catalog: { type: 'boolean' }
      }
    },
    _meta: { ui: { visibility: ['app'] } }
  }
];

function detectNormalizedPlatform() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

async function settingsReceipt(saved, patch, refreshSchedule) {
  const receipt = publicSettings(saved);
  const cacheWarnings = [];
  const clean = async (cache, action) => {
    try {
      await action();
    } catch (error) {
      const code = error.code || 'CACHE_CLEANUP_FAILED';
      console.error('[agy-market:settings] Cache cleanup failed after save', {
        revision: saved.settingsRevision, cache, code, message: error.message
      });
      cacheWarnings.push({ cache, code });
    }
  };
  if (patch.assetCacheMiB !== undefined) await clean('assets', enforceAssetCacheLimit);
  if (patch.catalogUrl !== undefined) await clean('pages', clearPages);
  if (cacheWarnings.length) receipt.cacheWarnings = cacheWarnings;
  if (refreshSchedule) {
    try {
      await refreshUpdateSchedule();
    } catch (error) {
      const code = error.code || 'UPDATE_SCHEDULE_REFRESH_FAILED';
      console.error('[agy-market:settings] Schedule refresh failed after save', {
        revision: saved.settingsRevision, code, message: error.message
      });
      receipt.scheduleWarning = { code };
    }
  }
  return receipt;
}

export async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'management_overview': return getManagementOverview();
    case 'extension_annotations': return getExtensionAnnotations();
    case 'extension_annotation_set': return setExtensionAnnotation(args);
    case 'extension_group_change': return changeExtensionGroup(args);
    case 'host_management_capabilities': return getHostManagementCapabilities();
    case 'diagnostics_export': return buildDiagnosticReport();
    case 'extension_backups': return listExtensionBackups(args);
    case 'extension_backup_delete': return deleteExtensionBackup(args);
    case 'extension_backup_reconcile': return reconcileExtensionBackup(args);
    case 'extension_rollback_prepare': return prepareExtensionRollback(args);
    case 'extension_rollback_cancel': return cancelExtensionRollback(args);
    case 'extension_rollback_commit': return commitExtensionRollback(args);
    case 'open_market': {
      const { catalog, source, syncedAt } = await getCatalog({ preferLocal: true });
      return {
        ui: {
          mode: 'market',
          initialTab: args.tab,
          initialQuery: args.query,
          initialCategory: args.category
        },
        itemCount: catalog.itemCount,
        source,
        syncedAt
      };
    }
    case 'market_view_state': {
      if (args.readmePreference !== undefined) {
        const { id, language } = args.readmePreference ?? {};
        if (args.view !== undefined || typeof id !== 'string' || !id.trim() || id.length > 512) {
          throw new Error('Invalid README preference request');
        }
        return accessReadmePreference(id, language);
      }
      const file = path.join(getMarketPaths().root, 'market-view.json');
      if (args.view === undefined) {
        await pendingViewWrite;
        const saved = await readJsonSafe(file, null);
        const view = saved === null ? null : validateMarketView(saved);
        const snapshot = args.restorePage ? await restorePage(view, MARKET_VERSION) : undefined;
        return snapshot ? { view, snapshot } : { view };
      }
      const view = validateMarketView(args.view);
      const write = () => atomicWriteJson(file, view);
      const pending = pendingViewWrite ? pendingViewWrite.then(write, write) : write();
      pendingViewWrite = pending;
      try {
        await pending;
        return { view };
      } finally {
        if (pendingViewWrite === pending) pendingViewWrite = null;
      }
    }
    case 'search_catalog_for_agent': {
      const { catalog } = await getCatalog({ preferLocal: true });
      const limit = Math.min(Math.max(Number(args.limit) || 5, 1), 8);
      const matches = filterCatalogItems(catalog.items, {
        query: args.query || '',
        category: args.category || 'all'
      })
        .slice(0, limit)
        .map((item) => ({
          id: item.id,
          name: item.name,
          displayName: item.displayName,
          summary: item.summary,
          category: item.category,
          type: item.type,
          sourceFormat: item.sourceFormat,
          ...catalogPresentation(item),
          riskHint: item.riskHint,
          platforms: item.platforms || ['windows', 'macos', 'linux'],
          iconUrl: item.iconUrl || '',
          readmeUrl: item.readmeUrl || '',
          repo: item.repo,
          latest: { version: item.latest?.version || 'main' },
          stats: { stars: item.stats?.stars || 0 },
          stars: item.stats?.stars || 0,
          repoUrl: item.repo.url
        }));
      return { ui: { mode: 'inline' }, query: args.query || '', count: matches.length, matches };
    }
    case 'host_env_info': {
      const cli = await probeAgyCli();
      return {
        platform: detectNormalizedPlatform(),
        arch: os.arch(),
        nodeVersion: process.version,
        agyCli: cli
      };
    }
    case 'catalog_list': {
      if (args.metadataId) return getCatalogRepositoryMetadata(args.metadataId);
      const force = Boolean(args.forceRefresh);
      const context = await pageContext(args, MARKET_VERSION);
      const res = await getCatalog({ forceRefresh: force, preferLocal: !force, refreshIfStale: args.refreshIfStale === true });
      const intake = catalogIntakePresentation(res.catalog);
      if (intake.intakeStatus === 'invalid') {
        console.error('[agy-market:catalog] Invalid intake summary', { source: res.source, generatedAt: res.catalog.generatedAt });
      }
      const verifiedOnly = args.verifiedOnly === true;
      const { items: filtered, matchCounts, domainCounts, verifiedCount, sectionCounts, categoryCounts } =
        searchCatalogSnapshot(res.catalog, args);
      const pageSize = args.pageSize === 0 ? filtered.length || 1 : Math.min(Math.max(Number(args.pageSize) || 20, 1), 200);
      const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
      const page = Math.min(Math.max(Number(args.page) || 1, 1), totalPages);
      const start = (page - 1) * pageSize;
      const items = filtered.slice(start, start + pageSize).map((item) => ({ ...item, ...catalogPresentation(item) }));
      const result = {
        source: res.source,
        syncedAt: res.syncedAt,
        generatedAt: res.catalog.generatedAt,
        lastAttemptAt: res.lastAttemptAt,
        retryAt: res.retryAt,
        isStale: Boolean(res.isStale),
        refreshStatus: res.refreshStatus,
        staleWarning: res.staleWarning,
        ...intake,
        verifiedOnly,
        matchCounts,
        verifiedCount,
        items,
        totalCount: res.catalog.itemCount,
        filteredCount: filtered.length,
        page,
        pageSize,
        totalPages,
        categoryCounts,
        sectionCounts,
        pluginDomains: PLUGIN_DOMAINS,
        domainCounts
      };
      if (context) {
        try {
          result.snapshotId = await savePage(context, result);
        } catch (error) {
          console.error('[agy-market:catalog] Cannot persist page', context.section, page, error.message);
        }
      }
      return result;
    }
    case 'catalog_preview_images': {
      const { catalog } = await getCatalog({ preferLocal: true });
      const item = catalog.items.find(({ id }) => id === args.id);
      return { screenshots: await cachedCatalogPreviews(item, catalog.generatedAt, { forceRefresh: args.forceRefresh === true }) };
    }
    case 'catalog_readme':
      return fetchReadme(args.readmeUrl);
    case 'asset_proxy':
      return proxyAssetAsDataUri(args.url, { forceRefresh: args.forceRefresh === true });
    case 'item_icon_proxy':
      return resolveItemIconDataUri(args, { forceRefresh: args.forceRefresh === true });
    case 'installed_list':
      return listAntigravityExtensions();
    case 'scan_local_extensions':
      return scanLocalExtensions();
    case 'connect_local_extensions':
      return connectLocalExtensions({ ids: args.ids, confirmed: args.confirmed });
    case 'adopt_installed':
      return adoptInstalledExtensions({
        ids: args.ids || null,
        adoptAll: Boolean(args.adoptAll),
        confirmedSource: args.confirmedSource,
        confirmedSources: args.confirmedSources
      });
    case 'install_task_start':
      return startInstallTask({ source: args.source, expectedUpdateTarget: args.expectedUpdateTarget, checkForUpdate: args.checkForUpdate });
    case 'install_task_status':
      return getInstallTask(args.taskId);
    case 'install_task_list':
      return listInstallTasks({ hideDismissed: true });
    case 'install_task_dismiss':
      return dismissInstallTasks(args.taskIds, args.scope === undefined ? 'notifications' : args.scope);
    case 'install_task_cancel':
      return cancelInstallTask(args.taskId);
    case 'install_task_retry':
      return retryInstallTask(args.taskId);
    case 'install_task_commit':
      return commitInstallTask(args);
    case 'install_prepare':
      return installPrepare({ source: args.source, expectedUpdateTarget: args.expectedUpdateTarget,
        checkForUpdate: args.checkForUpdate === true });
    case 'install_commit':
      return installCommit(args);
    case 'install_cancel':
      return installCancel(args.jobId);
    case 'uninstall_item':
      return uninstallItem({
        id: args.id,
        restoreSnapshot: Boolean(args.restoreSnapshot),
        forceRestore: args.forceRestore === true
      });
    case 'updates_check':
      return checkUpdatesWithSchedule({ ids: args.ids || null, includeChangelog: args.includeChangelog === true, refreshCatalog: args.refreshCatalog === true });
    case 'updates_schedule_status':
      return getUpdateScheduleStatus();
    case 'updates_acknowledge':
      return acknowledgeUpdateNotifications(args.keys);
    case 'market_update_check':
      return checkOfficialMarketRelease({ automatic: args.automatic === true });
    case 'market_update_status':
      return { ...await getMarketUpdateStatus(), uiVersion: MARKET_VERSION };
    case 'market_update_ui': {
      if (args.version !== undefined) {
        if (args.version !== MARKET_VERSION) throw new Error('Requested AGY Market UI does not match the running version');
      } else {
        // The first in-place refresh clients identify the bundle by update job.
        const state = await getMarketUpdateStatus();
        if (state.status !== 'installed' || !args.jobId || args.jobId !== state.jobId || state.version !== MARKET_VERSION) {
          throw new Error('The requested AGY Market update is not installed');
        }
      }
      const html = await readRunningMarketUi();
      console.error('[agy-market:self-update] Serving updated UI', MARKET_VERSION, args.jobId || 'version check');
      return { version: MARKET_VERSION, html };
    }
    case 'market_update_stage':
      return args.automatic === true ? installAutomaticRelease(args.expectedVersion)
        : stageMarketSelfUpdate({ expectedVersion: args.expectedVersion });
    case 'market_update_cancel':
      return cancelMarketSelfUpdate({ jobId: args.jobId });
    case 'updates_set_skipped':
      return setUpdateSkipped(args);
    case 'updates_batch_plan':
      return planBatchUpdates(args.updates || []);
    case 'backup_export':
      return exportBackupManifest({ summaryOnly: args.summaryOnly === true });
    case 'backup_import_dry_run':
      return dryRunImportManifest(args.manifest);
    case 'backup_gist_push':
      return syncBackupToGist(args);
    case 'backup_gist_pull':
      return pullBackupFromGist(args);
    case 'backup_webdav_push': {
      const { url, username, password } = args;
      return syncBackupToWebDav({ url, username, password });
    }
    case 'backup_webdav_pull': {
      const { url, username, password } = args;
      return pullBackupFromWebDav({ url, username, password });
    }
    case 'snapshots_list':
      return { snapshots: await listPatchSnapshots() };
    case 'snapshot_create':
      return createPatchSnapshot(
        String(args.pluginId || 'manual-patch').trim() || 'manual-patch',
        (args.paths || []).map((p) => String(p || '').trim()).filter(Boolean)
      );
    case 'snapshot_restore':
      return restorePatchSnapshot(args.snapshotId, { force: args.force === true });
    case 'snapshot_record_post_patch':
      return recordPostPatchHashes(args.snapshotId);
    case 'settings_get':
      return publicSettings(await loadSettings());
    case 'settings_set': {
      if (args.resetDefaults) {
        invalidateCatalogMemoryCache();
        const saved = await saveSettings({
          proxyPrefix: '',
          routeOrder: DEFAULT_SETTINGS.routeOrder,
          mirrors: DEFAULT_SETTINGS.mirrors,
          catalogUrl: DEFAULT_SETTINGS.catalogUrl
        }, { expectedRevision: args.expectedRevision, expectedFieldRevisions: args.expectedFieldRevisions });
        resetNetworkRoutes();
        return settingsReceipt(saved, { catalogUrl: saved.catalogUrl }, true);
      }
      const patch = Object.fromEntries(
        Object.entries(args).filter(([key]) => Object.hasOwn(DEFAULT_SETTINGS, key))
      );
      if (patch.updateCheckIntervalHours !== undefined && !UPDATE_CHECK_INTERVAL_HOURS.includes(patch.updateCheckIntervalHours)) {
        throw new Error('updateCheckIntervalHours must be 1, 3, 6, 12, or 24');
      }
      if (patch.autoCheckUpdates !== undefined && typeof patch.autoCheckUpdates !== 'boolean') {
        throw new Error('autoCheckUpdates must be a boolean');
      }
      if (patch.backupRetentionCount !== undefined && (!Number.isInteger(patch.backupRetentionCount) ||
          patch.backupRetentionCount < 1 || patch.backupRetentionCount > 20)) {
        throw new Error('backupRetentionCount must be an integer from 1 to 20');
      }
      if (patch.assetCacheMiB !== undefined && (!Number.isInteger(patch.assetCacheMiB) ||
          patch.assetCacheMiB < 50 || patch.assetCacheMiB > 2048)) {
        throw new Error('assetCacheMiB must be an integer from 50 to 2048');
      }
      if (patch.githubToken !== undefined) {
        if (typeof patch.githubToken !== 'string' || /\s/.test(patch.githubToken.trim())) {
          throw new Error('GitHub Token 必须是单行字符串');
        }
        patch.githubToken = patch.githubToken.trim();
      }
      if (patch.catalogUrl !== undefined) {
        const cleanUrl = String(patch.catalogUrl).trim();
        if (cleanUrl) {
          const url = new URL(cleanUrl);
          if (url.protocol !== 'https:' || url.username || url.password) {
            throw new Error('catalogUrl 必须使用不含凭据的 HTTPS 地址');
          }
        }
        patch.catalogUrl = cleanUrl || DEFAULT_SETTINGS.catalogUrl;
        invalidateCatalogMemoryCache();
      }
      if (Array.isArray(patch.mirrors)) {
        patch.mirrors = patch.mirrors.map((m) => String(m || '').trim()).filter((m) => /^https?:\/\//i.test(m));
      }
      if (Array.isArray(patch.routeOrder)) {
        const allowed = new Set(['proxy', 'direct', 'mirror']);
        const cleanOrder = patch.routeOrder.map((x) => String(x || '').trim()).filter((x) => allowed.has(x));
        if (cleanOrder.length > 0) patch.routeOrder = [...new Set(cleanOrder)];
        else delete patch.routeOrder;
      }
      if (Array.isArray(patch.savedIds)) {
        patch.savedIds = [...new Set(patch.savedIds.map((x) => String(x || '').trim()).filter(Boolean))];
      }
      if (patch.webdavUrl !== undefined) {
        const cleanDav = typeof patch.webdavUrl === 'string' ? patch.webdavUrl.trim() : patch.webdavUrl;
        patch.webdavUrl = cleanDav === '' ? '' : parseWebDavUrl(cleanDav).href;
      }
      if (patch.gistId !== undefined) patch.gistId = String(patch.gistId).trim();
      if (patch.webdavUser !== undefined) patch.webdavUser = String(patch.webdavUser).trim();
      const saved = await saveSettings(patch, { favoriteChange: args.favoriteChange,
        expectedRevision: args.expectedRevision, expectedFieldRevisions: args.expectedFieldRevisions });
      if (['proxyPrefix', 'routeOrder', 'mirrors'].some((key) => Object.hasOwn(patch, key))) resetNetworkRoutes();
      const refreshSchedule = patch.githubToken !== undefined || patch.autoCheckUpdates !== undefined || patch.updateCheckIntervalHours !== undefined;
      return settingsReceipt(saved, patch, refreshSchedule);
    }
    case 'backup_restore':
      return backupRestore(args);
    case 'backup_apply_preferences': {
      const result = await applyBackupPreferences(args.manifest);
      if (result.applied) await refreshUpdateSchedule();
      return result.applied ? { ...result, settings: publicSettings(result.settings) } : result;
    }
    case 'diagnostics_info': {
      const [diag, cli] = await Promise.all([getNetworkDiagnostics(), probeAgyCli()]);
      return {
        ...diag,
        host: {
          platform: detectNormalizedPlatform(),
          arch: os.arch(),
          nodeVersion: process.version,
          agyCli: cli
        }
      };
    }
    case 'cache_clear': {
      const res = await clearMarketCaches({
        assets: args.assets !== false,
        catalog: Boolean(args.catalog)
      });
      if (args.assets !== false) clearReadmeCache();
      if (args.catalog) {
        invalidateCatalogMemoryCache();
        await clearPages();
      }
      return res;
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

export async function handleRpcMessage(msg) {
  const { id, method, params } = msg;

  try {
    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          serverInfo: { name: 'agy-market', version: MARKET_VERSION },
          capabilities: { tools: {}, resources: { listChanged: true } }
        }
      };
    }

    if (method && method.startsWith('notifications/')) return null;

    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
    }

    if (method === 'resources/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resources: [
            {
              uri: UI_RESOURCE_URI,
              name: 'AGY Market App',
              mimeType: 'text/html;profile=mcp-app',
              _meta: { ui: { prefersBorder: false, csp: { resourceDomains: [] } } }
            }
          ]
        }
      };
    }

    if (method === 'resources/read') {
      if (typeof params?.uri !== 'string' || !MARKET_UI_URI_PATTERN.test(params.uri)) {
        throw new Error(`Resource not found: ${params?.uri}`);
      }
      if (params.uri !== UI_RESOURCE_URI) {
        console.error('[agy-market:mcp] Host requested a cached UI address', params.uri, UI_RESOURCE_URI);
      }
      const html = await readRunningMarketUi();
      return {
        jsonrpc: '2.0',
        id,
        result: {
          contents: [
            {
              uri: params.uri,
              mimeType: 'text/html;profile=mcp-app',
              text: html,
              _meta: { ui: { prefersBorder: false, csp: { resourceDomains: [] } } }
            }
          ]
        }
      };
    }

    if (method === 'tools/call') {
      const payload = await handleToolCall(params?.name, params?.arguments || {});
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: params?.name === 'market_update_ui'
            ? 'AGY Market UI v' + payload.version
            : JSON.stringify(payload) }],
          structuredContent: payload
        }
      };
    }

    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` }
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32000, message: err.message || String(err) }
    };
  }
}

export function startStdioServer() {
  initializeInstallTasks()
    .then(async () => cleanupStaleTmpDirs({ protectedJobIds: await getProtectedInstallJobIds() }))
    .catch((error) => console.error('[agy-market:mcp] Could not recover install tasks or clear stale temporary files', error));
  startUpdateScheduler().catch((error) => console.error('[agy-market:mcp] Could not initialize background update checks', error));
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.once('close', stopUpdateScheduler);
  rl.once('close', startMarketReleaseScheduler());
  rl.once('close', () => {
    shutdownInstallTasks().catch((error) => console.error('[agy-market:mcp] Could not persist interrupted install tasks', error));
  });
  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    try {
      const msg = JSON.parse(trimmed);
      const reply = await handleRpcMessage(msg);
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err.message}` }
        }) + '\n'
      );
    }
  });
}
