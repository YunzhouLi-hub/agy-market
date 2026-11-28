<div align="center">

<img src="packages/plugin/assets/logo.svg" alt="AGY Market Logo" width="88" />

# AGY Market

**Google Antigravity 应用内社区插件市场（MCP App + 零依赖 Node.js MCP Server + 伴生 Skill）**

*In-App Community Extension Marketplace for Google Antigravity — 0-Token Browsing, Multi-Ecosystem Adaptation & Static Pre-Install Security Audit*

[![Version](https://img.shields.io/badge/version-v0.1.0-10b981?style=flat-square)](packages/plugin/plugin.json)
[![CI Verify](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml/badge.svg)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml)
[![Sync Catalog](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/sync-catalog.yml/badge.svg)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/sync-catalog.yml)
[![Catalog](https://img.shields.io/badge/catalog-13%2C195%2B_items-0ea5e9?style=flat-square)](packages/registry/sources.json)
[![Node.js](https://img.shields.io/badge/node-%3E%3D18.18%20(20%2B)-22c55e?style=flat-square)](package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square)](LICENSE)

[简体中文文档](#简体中文文档) · [English Documentation](#english-documentation) · [English Standalone (`README.en.md`)](./README.en.md) · [PRD 技术规格](./docs/PRD.md)

</div>

---

## 界面预览 / Visual Showcase

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Obsidian 深色工作台（桌面端全屏 + 行为推荐扇形区）</strong><br/>
      <sub>Obsidian Dark Workspace · Fan Recommendations & Sticky Dock</sub>
      <br/><br/>
      <img src="docs/assets/preview-dark.png" alt="AGY Market Dark Theme" />
    </td>
    <td width="50%" align="center">
      <strong>Porcelain 浅色模式 + 完整英文化界面</strong><br/>
      <sub>Light Theme & Full English Localization</sub>
      <br/><br/>
      <img src="docs/assets/preview-light.png" alt="AGY Market Light Theme" />
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <strong>富文本 README 详情弹窗（居中徽章 / GFM 表格 / 折叠面板 / 代码块）</strong><br/>
      <sub>Rich README Preview Modal (Badges, GFM Tables, Collapsible Details & Code Blocks)</sub>
      <br/><br/>
      <img src="docs/assets/preview-detail.png" alt="AGY Market README Detail Modal" width="760" />
    </td>
  </tr>
</table>

---

<a id="简体中文文档"></a>

## 简体中文文档

### 版本信息

| 项目 | 当前值 | 说明 |
| :--- | :--- | :--- |
| **当前版本** | `v0.1.0` | 插件清单与工作区 Monorepo 统一版本（见 [`plugin.json`](packages/plugin/plugin.json)） |
| **目录规模** | `13,195+` | 涵盖 850+ 插件、77+ 主题补丁、12,268+ Skills 与 MCP 服务 |
| **运行时要求** | `Node.js >= 18.18.0`（推荐 `20+`） | 构建产物**零外部运行依赖**（不含 `node_modules`） |
| **UI 协议** | `SEP-1865 MCP Apps` | 单文件打包（`web/dist/app.html` &lt; `1 MiB`） |
| **宿主兼容性** | Windows / macOS / Linux | 严格只读 Antigravity 核心配置，不修改 `~/.gemini/config/config.json` |

---

### 核心特性

1. **三形态 Obsidian Liquid-Glass 界面**
   - 基于 `@modelcontextprotocol/ext-apps` 单文件内联打包（`esbuild` 构建 `< 1 MiB`），同时支持 Antigravity **左侧全屏扩展视图（`global`）**、**右侧辅助栏（`aux_pane`）** 以及聊天区 **`/find-plugin` 内联推荐卡片**。
   - **个性化行为推荐扇形区**：纯本地行为偏好打分（`0 Token`、不上传数据），结合近期搜索、分类点击、详情浏览、收藏与已装生态推荐扩展；支持**扇形弧面排列**、**边缘渐变虚化**、**滑过高亮聚焦**、**长悬停（`260ms`）抽出展示详情并移开复原**，整区支持一键折叠。
   - **顶部固定控制区 + 分页浏览**：搜索栏、`AI 搜索` 开关、分类胶囊、状态/风险/平台筛选与排序全部锁定在顶部玻璃面板中，下方列表独立滚动并支持 **`20 / 50 / 100` 项/页** 自由切换。
   - **富文本详情预览与双主题双语**：内置完整 Markdown + 安全 HTML 子集渲染器（支持居中排版、主题自适应 `<picture>`、嵌套引用徽章、GFM 表格、`<details>` 折叠与安全外链），支持深/浅色实时切换与完整中英双语。

2. **日常操作 0 Token 消耗**
   - 所有目录检索、四态筛选（`全部状态 / 未安装 / 已安装 / 可更新`）、静态安全体检、安装/卸载、更新比对及备份恢复均通过 `_meta.ui.visibility: ["app"]` 在本地闭环执行，**零对话额度消耗**。
   - 仅当用户主动调用 `/find-plugin` 或显式开启搜框旁的「AI 搜索」并按回车时，才调用精简的 `search_catalog_for_agent` 工具。

3. **九大静态安全规则与无损回滚**
   - **纯 Node 双格式安全解压**：内置零外部依赖的 `.zip` 与 `.tar.gz` 解析器，强制拦截 Zip-Slip 路径穿越、符号链接逃逸及隐藏混淆脚本，安装前按九大规则给出明确风险评级（`低 / 中 / 高`）。
   - **高危脚本默认隔离**：安装脚本（`install-script` 等）默认以 `*.blocked` 重命名隔离执行权限，并持久化安装能力指纹。
   - **Windows 占用安全写入 + 快照回滚**：针对 Windows 下 Antigravity 文件锁采用 `~/.agy-market/tmp/` 暂存与原子重试替换；针对补丁类扩展支持安装前 SHA-256 快照创建、改后哈希补录（`snapshot_record_post_patch`）及卸载时联动还原（可检测客户端是否已升级）。
   - **绝对不碰客户端核心配置**：严格只读 Antigravity 状态与 `~/.agents/skills`、`~/.gemini/config/` 目录，**绝不写入 `~/.gemini/config/config.json`**。

4. **多源生态聚合与跨平台自动转换**
   - 每日定时从 **14 大社区/官方聚合源** 与 **GitHub Topics 增量发现引擎** 构建并发布全量索引（含 Antigravity 生态、Anthropic 官方 Claude 插件集、MCP Servers 聚合库、Gemini CLI 扩展集与社区 Skill 索引库）。
   - 支持 **Claude Code Plugin**（`.claude-plugin/plugin.json` / `.mcp.json`）与 **Gemini Extension**（`gemini-extension.json`）自动转换为 Antigravity 兼容结构（`plugin.json` + `mcp_config.json`）。

5. **国内网络四级回退与云备份同步**
   - 支持可调整优先级的**四级网络回退**：自定义 HTTPS 代理前缀 → GitHub 直连 → 内置多镜像（`ghfast.top`、`ghproxy.net`）+ `jsDelivr` → 本地缓存与内置离线种子目录。
   - 自动拦截代理返回 `HTTP 200 HTML` 劫持页，支持域名熔断保护与 `50 MiB` LRU 图片缓存。
   - 支持本地 JSON 清单导入导出（带 **Dry-Run 差异预览**）、**GitHub Private Gist** 与 **WebDAV** 云同步（任何清单永不导出代理或访问令牌）。

---

### 快速开始

#### 1. 克隆并验证构建

```bash
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install
npm run build      # 构建单文件前端 web/dist/app.html
npm run validate   # 校验插件清单、结构规范与体积（< 8 MiB）
npm test           # 运行 shared / registry / plugin 全部 30 项单元测试
```

> 如需从远端重新拉取并聚合最新社区全量目录：
>
> ```bash
> npm run build:catalog          # 联网聚合最新索引（可选设置 GITHUB_TOKEN 提升限额）
> npm run build:catalog:offline  # 仅使用内置数据源离线重建目录
> ```

#### 2. 一键安装到本地 Google Antigravity

```bash
npm run install:local
```

该脚本会将独立可运行的零依赖插件包与内置种子目录复制到 `~/.gemini/config/plugins/agy-market/`（支持 Windows 目录占用下的就地热更新）：
- 安装完成后 Antigravity 会自动发现并加载扩展；
- 若刚覆盖更新了服务端代码，在 Antigravity 的「自定义扩展 / MCP Servers」中刷新一次 `agy-market_agy-market`（或重启客户端）即可使用最新版本。

#### 3. 社区插件投稿与校验

欢迎通过 [Submit Plugin Issue 模板](./.github/ISSUE_TEMPLATE/submit-plugin.yml) 提交开源插件或 Skill，提交前可在本地先执行格式与合法性校验：

```bash
npm run validate:submission -- path/to/submission.json
```

---

### 目录结构

```text
agy-market/
├── packages/
│   ├── plugin/                  # 独立可分发插件包（零外部运行时依赖）
│   │   ├── plugin.json          # Antigravity 插件元数据（v0.1.0）
│   │   ├── mcp_config.json      # stdio MCP Server 启动配置
│   │   ├── assets/logo.svg      # Obsidian Orbital A-Prism SVG 图标
│   │   ├── skills/find-plugin/  # 伴生 /find-plugin 对话引导 Skill
│   │   ├── server/              # Node.js MCP Server（安装/扫描/解压/备份/快照）
│   │   ├── web/src/             # Obsidian UI 源码（index.html / styles.css / bridge.mjs）
│   │   └── web/dist/app.html    # 单文件内联构建产物（< 1 MiB）
│   ├── registry/                # 14 大多源社区索引聚合脚本与 Seed/Override 数据
│   └── shared/                  # 前后端与索引共享校验 Schema 与 URL 工具
├── scripts/
│   ├── install-local.mjs        # 一键安装/热更新至 ~/.gemini/config/plugins/agy-market
│   ├── export-ui-html.mjs       # 导出可脱离宿主直接预览的 agy-market-ui-preview.html
│   └── run-tests.mjs            # 跨平台（Windows/macOS/Linux + Node 18/20/24）测试运行器
├── docs/
│   ├── PRD.md                   # 完整产品需求与技术架构规格
│   └── assets/                  # README 预览截图资源
└── .github/workflows/
    ├── ci.yml                   # Ubuntu + Windows 双平台构建、校验与单测 CI
    └── sync-catalog.yml         # 每日定时聚合目录并发布 catalog-latest Release
```

---

### 内置 MCP 工具权限矩阵

| 可见性 | 工具名 | 用途说明 |
| :--- | :--- | :--- |
| `model` + `app` | `open_market` | 打开 AGY Market 完整界面（支持 `global` 全屏与 `aux_pane` 辅助栏） |
| `model` + `app` | `search_catalog_for_agent` | 响应 `/find-plugin` 或用户主动 AI 搜索，返回精简候选并渲染内联卡片 |
| `app` (0 Token) | `catalog_list` / `catalog_readme` / `asset_proxy` | 目录分页筛选、多路 README 拉取与防劫持图片代理缓存 |
| `app` (0 Token) | `install_prepare` / `install_commit` / `install_cancel` / `uninstall_item` | 安全体检、双格式安全解压、跨生态转换与卸载回滚 |
| `app` (0 Token) | `installed_list` / `host_env_info` / `updates_check` / `updates_batch_plan` | 本机只读盘点、权限增量对比与高风险批量更新拦截 |
| `app` (0 Token) | `backup_*` / `snapshot_*` / `settings_get` / `settings_set` | JSON / Private Gist / WebDAV 云同步、文件级无损快照与加速线路设置 |

---

<a id="english-documentation"></a>

## English Documentation

### Version & Runtime Matrix

| Item | Value | Notes |
| :--- | :--- | :--- |
| **Current Version** | `v0.1.0` | Synced across [`plugin.json`](packages/plugin/plugin.json) and workspace packages |
| **Catalog Coverage** | `13,195+` | 850+ plugins, 77+ themes/patches, 12,268+ Skills & MCP servers |
| **Runtime Requirement** | `Node.js >= 18.18.0` (`20+` recommended) | **Zero runtime `node_modules`** required inside the distributed plugin |
| **UI Protocol** | `SEP-1865 MCP Apps` | Single-file bundled UI (`web/dist/app.html` &lt; `1 MiB`) |
| **Host Safety** | Windows / macOS / Linux | Strictly read-only toward host config; never writes `~/.gemini/config/config.json` |

---

### Key Features

1. **Three-Form Obsidian Liquid-Glass UI**
   - Single-file bundle built with `@modelcontextprotocol/ext-apps` and `esbuild`, supporting Antigravity **Left Global Panel (`global`)**, **Right Auxiliary Pane (`aux_pane`)**, and **In-Chat Inline Suggestion Cards (`/find-plugin`)**.
   - **Behavior-Driven Fan Recommendation Deck**: Locally scores recent searches, category clicks, inspected items, favorites, and installed extensions with **0 Tokens**. Features radial fan geometry, progressive edge blur/fade, hover highlight glow, **260ms dwell pull-out drawer**, and a collapsible header toggle.
   - **Sticky Search & Category Dock + Pagination**: Search bar, AI search toggle, category pills, and filters stay pinned at the top while the catalog body scrolls independently with **`20 / 50 / 100` items per page** pagination.
   - **Rich README Preview, Dual Theme & Bilingual UI**: Renders GitHub READMEs cleanly (centered `<div align="center">`, theme-aware `<picture>` logos, nested/reference badges, GFM tables, `<details>`, and fenced code blocks) with Dark/Light theme switching and full EN/ZH localization.

2. **Zero-Token Everyday Operations**
   - All browsing, 4-status filtering (`All / Not Installed / Installed / Updatable`), static security audits, install/uninstall, update diffs, and cloud sync execute locally over `_meta.ui.visibility: ["app"]` without consuming LLM tokens.

3. **9-Rule Static Security Scanner & Lossless Rollback**
   - Pure-Node `.zip` & `.tar.gz` extraction blocking Zip-Slip path traversal and symlink escapes.
   - Automatically quarantines install scripts (`*.blocked`) and flags sensitive paths, client patches, remote pipe-execs, and obfuscation patterns.
   - Supports atomic staging for Windows file locks and pre/post-patch SHA-256 snapshots for conflict-aware lossless rollback.

4. **Multi-Ecosystem Aggregation & Auto-Conversion**
   - Daily automated ingestion across **14 official & community registries** plus GitHub Topics discovery.
   - Automatically converts **Claude Code Plugins** and **Gemini CLI Extensions** into Antigravity-compatible `plugin.json` + `mcp_config.json`.

5. **Resilient Multi-Route Networking & Backup Sync**
   - Configurable 4-tier fallback (`Custom Proxy -> Direct -> Mirrors & jsDelivr -> Cache / Bundled Seed`), HTTP 200 HTML-hijack rejection, circuit breaker, and `50 MiB` LRU image proxy cache.
   - Export/Import JSON manifests with Dry-Run diffing plus Private GitHub Gist and WebDAV sync (secrets are never exported).

---

### Quick Start (English)

```bash
# 1. Install dev dependencies, build single-file UI, validate & test
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install
npm run build
npm run validate
npm test

# 2. Deploy standalone plugin directly into local Google Antigravity
npm run install:local
```

Optional commands:
- `npm run build:catalog` — Rebuild the latest multi-ecosystem catalog from upstream sources.
- `npm run build:catalog:offline` — Rebuild catalog offline from bundled seeds and overrides.
- `node scripts/export-ui-html.mjs` — Export `agy-market-ui-preview.html` for standalone browser preview.

---

### License

Released under the [MIT License](LICENSE).
