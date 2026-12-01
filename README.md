<div align="center">

<img src="packages/plugin/assets/logo.svg" alt="AGY Market Logo" width="80" />

# AGY Market

**Antigravity 应用内社区扩展市场**

21,400+ 扩展索引、行为推荐扇形区、已有扩展一键纳管、安装前静态体检、快照回滚与多路加速

[![Version](https://img.shields.io/badge/Version-v0.1.9-3b82f6?style=flat-square)](packages/plugin/plugin.json)
[![CI](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)
[![Catalog](https://img.shields.io/badge/Catalog-21%2C400%2B-0ea5e9?style=flat-square)](packages/registry/sources.json)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18.18%20(20%2B)-22c55e?style=flat-square)](package.json)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-475569?style=flat-square)](package.json)

**简体中文** | [English](./README.en.md)

[界面预览](#界面预览) | [主要功能](#主要功能) | [已装纳管](#已装纳管) | [安装与使用](#安装与使用) | [配置说明](#配置说明)

</div>

---

<a id="界面预览"></a>

## 界面预览

<table>
  <tr>
    <td width="50%" align="center">
      <strong>Obsidian 深色工作台（桌面端全屏 + 行为推荐扇形区）</strong><br/>
      <sub>固定顶/底导航、2 秒悬停突出放大与独立列表滚动</sub>
      <br/><br/>
      <img src="docs/assets/preview-dark.png" alt="AGY Market Dark Theme" />
    </td>
    <td width="50%" align="center">
      <strong>Porcelain 浅色模式（完整英文界面）</strong><br/>
      <sub>暗/亮双主题隔离渲染与实时中英双语切换</sub>
      <br/><br/>
      <img src="docs/assets/preview-light.png" alt="AGY Market Light Theme" />
    </td>
  </tr>
  <tr>
    <td colspan="2" align="center">
      <strong>富文本 README 详情预览弹窗</strong><br/>
      <sub>支持居中区块、自适应徽章、GFM 表格、折叠详情与代码块</sub>
      <br/><br/>
      <img src="docs/assets/preview-detail.png" alt="AGY Market README Detail Modal" width="760" />
    </td>
  </tr>
</table>

---

<a id="主要功能"></a>

## 主要功能

| 模块 | 核心能力 | 说明 |
| :--- | :--- | :--- |
| **三形态工作台** | `global` 全屏 + `aux_pane` 辅助栏 + `/find-plugin` 内联卡 | 基于 `@modelcontextprotocol/ext-apps` 单文件内联打包（`< 1 MiB`） |
| **行为推荐扇形区** | 本地行为偏好评测 · 边缘柔和虚化 · 2 秒悬停浮出放大 | 纯本机统计（0 Token、不上传），支持一键刷新与折叠收纳 |
| **上下固定与分页** | 搜索/分类固定顶栏 + 分页栏固定底栏 + 中间独立滚动 | 支持 `20 / 50 / 100` 条/页切换，过滤结果再少也稳贴底部 |
| **日常 0 Token** | 搜索、筛选、体检、安装卸载、更新对比、备份全部本地执行 | 仅主动 `/find-plugin` 或开启「AI 搜索」回车时消耗对话额度 |
| **已有扩展纳管** | 自动扫描本机已装插件/Skills/补丁，一键接入市场统一管理 | 兼容 `.gemini/config/*` 与 `.agents/skills`，支持自保护防误删 |
| **安装前静态体检** | 查看能力声明、命中依据、处理建议和扫描覆盖范围 | 独立安装脚本默认以 `.blocked` 隔离，支持安装前/后 SHA-256 快照回滚 |
| **多源生态转换** | 聚合 37+ 社区源、Cline 市场、Templates、MCP Registry 与 Open VSX（`21,400+` 扩展） | 自动转换 Claude Code / Cursor 插件与 Gemini Extension 为 Antigravity 格式 |
| **网络与云同步** | 自定义代理 / 直连 / 多镜像 + `50 MiB` 图床缓存 | 支持 JSON Dry-Run 导入导出、GitHub Private Gist 与 WebDAV 同步 |

---

<a id="已装纳管"></a>

## 本机已安装扩展纳管

在安装 AGY Market 之前通过其他方式或手动放入本机目录的扩展与 Skills，无需重新下载即可直接纳入统一管理：

1. **自动只读盘点与匹配**：启动时只读扫描 `.gemini/config/plugins`、`.gemini/config/skills`、`.agents/skills`、`.gemini/config/sidecars` 与 `.agy-market/patches`，自动解析 `plugin.json`、`SKILL.md` Frontmatter 与 `.git/config` 仓库信息，并与 `13,195+` 社区目录自动匹配。
2. **按类型接入与更新**：在「已安装」页切换 **「插件」** 或 **「Skills & MCP」**，每组可独立筛选和翻页。点击 **「接入本组全部」** 或卡片上的 **「接入管理」**，即可运行本地静态体检并保存纳管记录。
3. **统一生命周期**：纳管扩展可以查看详情、导出备份及卸载。在扩展卡片点击 **「确认来源」**，核对仓库、分支和子目录后开启更新。旧版纳管记录也需确认一次。
4. **接入其他本机 Agent 的扩展**：默认列表显示 Antigravity 全局扩展。点击 **「扫描本机扩展」**，勾选兼容项后点 **「接入所选」**。Skill 和原生插件用 Antigravity 的全局发现清单引用原目录，独立 MCP 只新增连接定义。重名、格式不兼容或含凭据的条目会提示处理原因。

在 **「更新与诊断」** 中，使用 **「检查 AGY Market 版本」** 查询市场本身的正式版。扩展更新支持逐项扫描、批量更新和跳过指定版本或提交。启用 **「设置与备份」** 中的自动检查后，市场打开约 30 秒时首次检查，此后每 6 小时检查并提醒。批量更新逐项执行安装前体检，需人工确认的扩展保留在列表中。

全局安装的 AGY Market 支持在版本检查结果中点击 **「下载并安装更新」**。安装包通过官方 SHA-256 校验后会等待当前服务退出。看到安装包已校验后，完全退出 Antigravity，稍候再打开即可加载新版。安装结果显示在「更新与诊断」，旧版本备份和安装日志位于插件目录旁的 `.agy-market-self-update`。也可以在 **「设置与备份」** 中单独打开 **「自动安装 AGY Market 正式版」**，在新的正式版发布时自动下载并等待退出后安装。此开关默认关闭。

---

<a id="安装与使用"></a>

## 安装与使用

### 版本与环境要求

- **当前版本**：`v0.1.9`
- **Node.js**：`>= 18.18.0`（推荐 `20+`，构建产物**零外部运行依赖**，不含 `node_modules`）
- **支持平台**：`Windows` / `macOS` / `Linux`

### 1. 构建与校验

```bash
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install
npm run build      # 构建单文件前端 web/dist/app.html
npm run validate   # 校验插件清单与包体积限制（< 8 MiB）
npm test           # 跨平台运行全部 31 项单元测试
```

### 2. 一键安装到本机 Antigravity

```bash
npm run install:local
```

脚本会将独立可运行的插件包与内置种子目录复制到 `~/.gemini/config/plugins/agy-market/`（支持 Windows 目录占用下的就地热更新）：
- 首次安装后 Antigravity 会自动发现并加载插件；
- 若更新了本地服务端或界面，在 Antigravity 的「自定义扩展 / MCP Servers」中刷新一次 `agy-market_agy-market`（或重启客户端）即可生效。

---

<a id="配置说明"></a>

## 配置说明

- **下载线路**：README 与图标可按「设置与备份」中的顺序使用代理和镜像。云端索引通过 HTTPS 直连下载。安装通过 GitHub 直连固定提交并逐文件核对 Git 对象哈希。
- **社区索引同步**：日常浏览默认秒开本机离线/缓存索引；运行 `npm run build:catalog`（联网）或 `npm run build:catalog:offline`（离线）可手动重建本地目录索引，GitHub Actions 每日定时更新 `catalog-latest`。
- **功能分类与卡片**：发现插件按界面、用量、模型、会话、记忆、开发、网页、多媒体、文档、集成、远程、安全和工作流分类。卡片展示已知版本、作者提供的截图及兼容性依据，未发布版本的项目显示分支。
- **DSH Market 兼容扩展**：在相应分区搜索 `dsh-market` 可找到从 [DSH Market](https://dshmarket.com/) 精选的原生插件、可适配插件和独立 Skills。目录定时检查清单与子目录，安装前仍校验 GitHub 提交并生成安全体检报告。

维护 DSH 来源时，把已核对的仓库、分支、清单路径和介绍录入 `packages/registry/sources.json` 的 `dshCompatibility`。日常目录构建会重新核对该清单。需要在现有目录上重建去重结果及已审条目时，运行 `node packages/registry/scripts/build-catalog.mjs --apply-overrides --refresh-dsh`。
- **凭据与快照**：GitHub PAT 仅发送到 GitHub 官方 API，设置页面只显示保存状态。补丁快照限于 Antigravity 应用目录。便携版可在启动 MCP 服务时设置 `AGY_MARKET_PATCH_ROOTS`，以本机绝对目录替换默认列表。多个目录在 Windows 用分号分隔，在 macOS 或 Linux 用冒号分隔。
- **体检与还原**：体检列出未扫描的随包依赖等覆盖限制，此类安装或更新需单独确认。补丁完成后可记录改后哈希，普通还原只覆盖当前哈希与该记录一致的文件。
- **WebDAV 备份**：填写最终的 HTTPS 文件地址，将用户名和密码填入各自的字段。每次请求限时 15 秒，上传和下载的备份上限为 4 MiB。服务器返回重定向时，需要改填最终地址。
- **插件投稿**：欢迎通过 [Submit Plugin Issue 模板](./.github/ISSUE_TEMPLATE/submit-plugin.yml) 提交新插件，本地可使用 `npm run validate:submission -- path/to/submission.json` 校验格式。

---

## English Overview

> Full standalone English documentation: **[README.en.md](./README.en.md)**

**AGY Market** (`v0.1.9`) is an in-app community extension marketplace for **Google Antigravity** built on the SEP-1865 MCP Apps protocol with zero external runtime dependencies.

- **Obsidian Liquid-Glass UI**: Supports full left sidebar (`global`), right auxiliary pane (`aux_pane`), and `/find-plugin` inline chat cards with Dark/Light themes and EN/中文 switching.
- **Behavior-Driven Fan Recommendations & Sticky Pagination**: Local 0-token recommendation fan with 2s hover-dwell zoom extract, collapsible header, sticky top search/filter bar, and bottom-pinned `20 / 50 / 100` pagination.
- **Adopt Existing Installed Extensions**: Automatically discovers pre-existing plugins & skills across `.gemini/config/*` and `.agents/skills`, matches them against `13,195+` catalog entries, and brings them under unified update/backup/uninstall management with 1 click.
- **Static Security Review & Rollback**. Reports declared capabilities, rule evidence, review steps, and scan coverage. Supports archive path checks, standalone script quarantine (`*.blocked`), and SHA-256 patch snapshots.

### Quick Start (English)

```bash
git clone https://github.com/YunzhouLi-hub/agy-market.git
cd agy-market
npm install && npm run build && npm run validate && npm test
npm run install:local
```

Released under the [MIT License](LICENSE).
