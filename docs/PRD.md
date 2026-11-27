# `agy-market` 产品需求与技术规格说明书（PRD & Tech Spec）

> **文档状态**：细化版 v1.0（面向 `d:\antigravity\market` 工程落地）
>
> **适用对象**：Google Antigravity 应用内社区插件市场（MCP App + Node.js MCP Server + 伴生 Skill）

## 1. 产品定位、用户画像与边界定义

### 1.1 一句话定位

专为 Google Antigravity 打造的**应用内社区插件市场**，覆盖官方 Agent Marketplace 未纳入的第三方社区插件、Sidecar 面板、高星 Skills、MCP 工具、主题皮肤与汉化补丁，提供“发现 → 静态安全体检 → 一键安装/更新 → 备份与快照回滚”的本地闭环。

### 1.2 目标用户与核心诉求

| 用户角色 | 典型使用场景 | 核心痛点 | 产品满足方式 | 
| ----- | ----- | ----- | ----- | 
| **普通 Antigravity 用户** | 想安装常用 Skill、主题或汉化补丁，但不熟悉命令行与目录结构 | 手动放错目录、GitHub 拉取失败、担心装到恶意脚本 | 应用内浏览 + 多路加速下载 + 风险可视化 + 一键落盘 | 
| **重度工作流玩家** | 管理十余个社区 Plugin/MCP/Sidecar，跨多台设备同步环境 | 升级靠手动 `git pull`、换机重新配环境耗时、跨生态插件不可用 | 统一更新中心 + Gist/WebDAV 备份恢复 + 跨生态自动转换 | 
| **国内网络环境用户** | 直连 GitHub 经常超时、README 图标裂图、代理返回错误页 | 下载中断、图片加载失败、脚本静默报错 | 四级镜像回退 + 载荷合法性校验 + 本地图床代理缓存 | 
| **社区插件作者** | 发布自研 Plugin/Skill/Sidecar 希望触达用户 | 缺少统一分发入口与元数据校验工具 | 标准 `catalog` 索引 + 校验脚本 + GitHub Issue 投稿模板 | 

### 1.3 明确的非目标（Non-Goals）

为避免范围蔓延并保证宿主安全，本项目明确**不做**以下内容：

1. **不直接改写 `~/.gemini/config/config.json`**：避免与 Antigravity Language Server 发生并发写冲突或破坏用户授权配置。

2. **不提供云端代码托管与商业付费闭环**：所有插件源码均直接源自 GitHub 等开源仓库，索引管线仅托管元数据（零服务器成本）。

3. **不默认静默执行第三方安装脚本**：任何包含 `install.sh` / `.ps1` / 客户端注入逻辑的插件，必须经用户显式确认，绝不自动运行。

4. **不强制依赖大模型完成日常操作**：浏览、搜索、筛选、扫描、安装、更新、备份全部由本地后端完成，日常使用 **0 Token 消耗**。

### 1.4 核心设计原则与量化验收指标

| 设计原则 | 工程落地约束 | 量化验收标准 | 
| ----- | ----- | ----- | 
| **零额外客户端** | 以标准 Antigravity 插件形态部署，通过 MCP App 原生接入 `global`、`aux_pane`、`inline` | 放入插件目录后即可在左侧栏全屏与右侧辅助栏打开 | 
| **日常零 Token 消耗** | 管理类工具全部设置 `_meta.ui.visibility = ["app"]`，对大模型不可见 | 商店内完成搜索、扫描、安装、更新全流程不触发任何 LLM 调用 | 
| **安全与可回滚优先** | 先下载到隔离临时目录 → 静态扫描 → 用户确认 → 补丁备份 → 原子落盘 | 高危特征 100% 拦截确认；安装中途异常 100% 清理临时文件且不损坏原目录 | 
| **国内网络开箱可用** | 直连/镜像/自定义代理自动回退 + 本地缓存 + 本地图床代理 | 单镜像失效时 5 秒内自动切换下一源；离线状态可正常浏览缓存目录与已装列表 | 
| **本地性能与响应** | 索引全量缓存在本地内存/磁盘，搜索筛选纯本地执行 | 500 条目内本地关键词搜索与多维筛选响应 `< 50ms` | 

## 2. 仓库组织与工程目录规划

### 2.1 仓库形态决策建议

建议 **MVP 阶段在 `d:\antigravity\market` 内采用 Monorepo（单一仓库多包结构）**，待 M2/M3 稳定后再决定是否将 `registry` 拆分为独立仓库，原因如下：

* 索引 Schema（`catalog.json`）与插件端解析逻辑在早期会高频联动迭代，同仓可共享 TypeScript 类型定义（`packages/shared`），避免字段漂移。

* GitHub Actions 仍可单独针对 `registry/` 目录定时触发并发布 `catalog.json` 到 Releases 或 `gh-pages`，不影响双仓的运维解耦。

### 2.2 推荐目录结构

```
d:\antigravity\market/
├── package.json                      # pnpm / npm workspaces 根配置
├── packages/
│   ├── shared/                       # 共享类型与校验 Schema（Catalog / ScanReport / Meta）
│   │   └── src/types.ts
│   ├── plugin/                       # Antigravity 插件本体（最终发布与安装产物）
│   │   ├── plugin.json               # name, displayName, description, logo, suggestedPrompts
│   │   ├── mcp_config.json           # 注册本地 Node.js MCP Server（使用 ${PLUGIN_ROOT}）
│   │   ├── assets/logo.svg           # 128x128+ 图标，预留 10% 安全边距
│   │   ├── skills/
│   │   │   └── find-plugin/SKILL.md  # Phase 3: /find-plugin 对话推荐技能
│   │   ├── server/                   # Node.js (>=20) MCP Server
│   │   │   ├── index.ts              # MCP Server 入口、ui:// 资源托管、Tool 注册
│   │   │   ├── catalog.ts            # 远程索引拉取、ETag 缓存、多路回退
│   │   │   ├── network.ts            # 代理链、超时熔断、载荷校验、图床代理缓存
│   │   │   ├── scanner.ts            # 静态安全扫描引擎与规则集
│   │   │   ├── installer.ts          # Tarball 流式解压、Zip-Slip 校验、原子落盘
│   │   │   ├── converter.ts          # Phase 2: Claude/Gemini/Skill 跨生态转换器
│   │   │   ├── updater.ts            # Phase 2: 版本比对与 Release Notes 拉取
│   │   │   ├── backup.ts             # Phase 2: 清单导入导出、Gist/WebDAV、补丁快照
│   │   │   ├── state.ts              # 市场本地状态存储（~/.agy-market/）
│   │   │   └── agy-bridge.ts         # 宿主只读盘点（LS RPC / CLI 探测 / 磁盘扫描）
│   │   └── web/                      # MCP App 前端（React + Vite + vite-plugin-singlefile）
│   │       └── src/                  # 打包为单个 < 10 MiB HTML 供 ui://market/app.html 返回
│   └── registry/                     # 云端索引管线（可按需独立拆仓）
│       ├── sources.json              # 人工精选 + awesome 列表 + GitHub Topics 规则
│       ├── overrides/                # 按插件 ID 存放的中文翻译、分类修正、风险标注
│       └── scripts/build-catalog.mjs # GitHub Action 抓取、校验、生成 catalog.json
└── .github/workflows/
    ├── sync-catalog.yml              # 每日定时构建并发布 catalog.json
    └── ci.yml                        # 单测、构建与插件包体积/规范校验

```

## 3. 核心数据模型与存储规范

### 3.1 本地状态目录隔离原则（关键细化）

**不要**把市场元数据写入被安装插件的根目录（例如写入 `~/.gemini/config/plugins/<id>/.agy-market-meta.json`），因为：

1. 可能触发 `agy plugin validate` 的未知文件告警或破坏部分插件的自校验逻辑；

2. 卸载或覆盖更新时容易误删追踪记录。

**推荐做法**：在用户目录建立独立状态目录 `~/.agy-market/`，集中管理所有市场数据：

| 路径 | 用途 | 
| ----- | ----- | 
| `~/.agy-market/settings.json` | 代理前缀、镜像偏好、语言设置、可选 GitHub PAT（或指向系统安全存储） | 
| `~/.agy-market/installed.json` | 本市场纳管的扩展安装记录（来源仓库、commit SHA、安装目标路径、安装时间、转换标记） | 
| `~/.agy-market/cache/catalog.json` | 最近一次成功拉取的云端目录缓存及 ETag | 
| `~/.agy-market/cache/assets/` | 本地代理缓存的插件图标与截图（带 LRU 清理，上限 50 MiB） | 
| `~/.agy-market/snapshots/<id>/<ts>/` | 高危补丁安装前的增量文件快照与校验清单 | 
| `~/.agy-market/tmp/` | 下载与静态安全扫描专用隔离临时目录（每次安装结束或启动时自动清理） | 

### 3.2 云端索引 Schema（`catalog.json`）

```
{
  "schemaVersion": "1.0.0",
  "generatedAt": "2026-11-27T00:00:00Z",
  "itemCount": 218,
  "items": [
    {
      "id": "owner__repo-name",
      "name": "repo-name",
      "displayName": { "zh-CN": "上下文监控面板", "en": "Context HUD" },
      "summary": { "zh-CN": "实时显示上下文占用与配额余量", "en": "Real-time context and quota HUD" },
      "category": "monitor",
      "type": "sidecar",
      "sourceFormat": "antigravity",
      "repo": {
        "owner": "example-org",
        "name": "context-hud",
        "defaultBranch": "main",
        "subdir": "",
        "url": "https://github.com/example-org/context-hud"
      },
      "latest": {
        "version": "1.2.0",
        "tag": "v1.2.0",
        "commitSha": "a1b2c3d4e5f6...",
        "publishedAt": "2026-11-20T12:00:00Z"
      },
      "platforms": ["windows", "macos", "linux"],
      "tags": ["hud", "quota", "sidecar"],
      "iconUrl": "https://raw.githubusercontent.com/...",
      "readmeUrl": "https://raw.githubusercontent.com/.../README.md",
      "stats": { "stars": 420, "forks": 35 },
      "riskHint": "medium",
      "capabilities": ["sidecar"],
      "status": "active"
    }
  ]
}

```

**字段约定**：

* `category` 枚举：`monitor`（监控与面板）、`workflow`（效率与工作流）、`skills-mcp`（跨生态 Skills & MCP）、`theme-patch`（主题美化与汉化补丁）、`account-env`（账号与环境管理）。

* `type` 枚举：`plugin`、`sidecar`、`skill`、`mcp`、`patch`。

* `sourceFormat` 枚举：`antigravity`、`claude-plugin`、`gemini-extension`、`skill-md`、`patch-script`。

* `status` 枚举：`active`、`deprecated`、`archived`（上游归档或失效时不直接删条，保留只读提示以免已装用户更新检测报错）。

### 3.3 本地安装记录 Schema（`~/.agy-market/installed.json`）

```
{
  "schemaVersion": "1.0.0",
  "records": {
    "owner__repo-name": {
      "id": "owner__repo-name",
      "installDirName": "context-hud",
      "targetPath": "~/.gemini/config/sidecars/context-hud",
      "type": "sidecar",
      "source": {
        "type": "catalog",
        "repoUrl": "https://github.com/example-org/context-hud",
        "branch": "main",
        "subdir": "",
        "installedVersion": "1.2.0",
        "installedCommitSha": "a1b2c3d4e5f6..."
      },
      "convertedFrom": null,
      "lastScanRisk": "medium",
      "snapshotId": null,
      "installedAt": "2026-11-27T06:00:00Z",
      "updatedAt": "2026-11-27T06:00:00Z"
    }
  }
}

```

## 4. 功能需求详细规格

### 4.1 发现页（Discover）与详情视图（Phase 1）

1. **分类与筛选**：

   * 顶部或左侧提供 5 大核心分类 + `全部` + `主题/补丁专区（带高风险角标）`。

   * 多维本地筛选：插件形态（`Plugin` / `Sidecar` / `Skill` / `MCP` / `Patch`）、支持平台（默认高亮当前 OS，不隐藏其他平台但标注不兼容）、安装状态（全部/未安装/已安装/可更新）、风险提示等级。

   * 排序方式：综合推荐（精选权重 + Star）、Star 数降序、最近更新降序。

2. **卡片信息密度控制**：

   * `global` 全屏视图：3\~4 列响应式卡片，展示图标、名称、形态标签、风险标签、2 行简介、作者、Star 数、平台图标、主操作按钮（`安装` / `已安装` / `更新`）。

   * `aux_pane` 窄栏视图：单列紧凑卡片，仅展示图标、名称、形态/风险小徽章、1 行简介与操作按钮，点击展开详情页。

3. **插件详情抽屉 / 视图**：

   * 基本信息头：名称、版本/Commit、作者、仓库直达链接、一键复制 GitHub URL、支持平台、已知权限能力预览。

   * README 渲染：通过本地后端拉取并做 XSS 清洗（Markdown 转安全 HTML），其中的外链图片走本地代理加载；若拉取失败则优雅降级展示 `summary` 与原文链接。

   * 操作区：安装 / 卸载 / 扫描预览 / 跳转生效引导。

4. **边界与异常状态**：

   * **首次启动无缓存且断网**：展示明确的网络诊断提示与“配置代理前缀”快捷入口，仍允许切换到“已安装”页管理本地插件。

   * **已有缓存但刷新失败**：顶部轻提示“当前展示本地缓存目录（上次同步于 X 小时前）”，不阻塞浏览。

### 4.2 安装前静态安全扫描引擎（Phase 1 核心差异化）

#### 扫描执行流水线

1. **下载到临时隔离目录**：写入 `~/.agy-market/tmp/<jobId>/archive.tar.gz`，禁止直接解压到 `~/.gemini/config/`。

2. **归档安全校验**：

   * 解压前校验 Magic Bytes（gzip/zip），限制最大解压体积（默认 `100 MiB`）与最大文件数（默认 `5000`），防止压缩炸弹；

   * 拦截 `../` 路径穿越（Zip-Slip）及指向解压根目录之外的符号链接。

3. **结构识别与权限提取**：

   * 解析 `plugin.json`、`hooks.json`、`mcp_config.json`、`sidecar.json`、`SKILL.md` 等清单；

   * 提取所有外部命令（如 `mcp_config.json` 中的 `command`/`args`、`hooks.json` 的触发事件与执行脚本、`sidecar.json` 的常驻进程配置）。

4. **静态规则扫描**：遍历脚本与文本文件（`.sh`、`.bash`、`.ps1`、`.bat`、`.cmd`、`.js`、`.mjs`、`.cjs`、`.ts`、`.py`、`.json`），按以下规则矩阵生成命中列表：

| 规则类别 | 规则 ID | 典型检测特征 | 风险等级 | 面向用户的白话说明 | 
| ----- | ----- | ----- | ----- | ----- | 
| **声明式自动执行** | `CAP_HOOKS` | 存在 `hooks.json` | 中（若含危险命令升为高） | 包含生命周期钩子，会在对话或工具调用前后自动运行本地脚本 | 
| **本地进程启动** | `CAP_MCP_CMD` | 存在 `mcp_config.json` | 中 | 会启动本地 MCP 进程，清单中展示完整启动命令与参数 | 
| **常驻后台进程** | `CAP_SIDECAR` | 存在 `sidecar.json` | 中 | 会运行后台 Sidecar 服务或自定义面板进程 | 
| **敏感凭据路径** | `RISK_SENSITIVE_PATH` | 匹配 `~/.ssh`、`~/.aws`、`~/.gemini/config/config.json`、Keychain/Credential Manager、浏览器 Cookie/Profile 路径 | 高 | 脚本中引用了本机敏感凭据或宿主核心配置文件路径 | 
| **客户端篡改/注入** | `RISK_CLIENT_PATCH` | 匹配 `resources/app`、`app.asar`、`--remote-debugging-port`、CDP 注入特征 | 高 | 试图修改 Antigravity 客户端程序文件或注入运行时代码 | 
| **远程下载即执行** | `RISK_PIPE_EXEC` | 匹配 `curl ... | sh/bash`、`wget ... | sh`、`iwr ... | iex`、`Invoke-Expression` | 高 | 存在从远程拉取脚本并直接执行的指令，无法在安装前审阅实际代码 | 
| **代码混淆特征** | `RISK_OBFUSCATION` | 超过 500 字符的连续 Base64/Hex 解码执行、`eval(atob(...))`、`new Function(...)` | 高 | 存在混淆或动态解码执行代码，难以确认实际行为 | 
| **可疑外连** | `RISK_SUSPICIOUS_NET` | 硬编码裸 IP（非 `127.0.0.1`/`localhost`）、短链域名或 webhook 域名发送本机环境变量/文件内容 | 高 | 存在向非标准域名或裸 IP 外传数据的可疑逻辑 | 
| **安装脚本** | `RISK_INSTALL_SCRIPT` | 包含 `install.sh` / `install.ps1` / `postinstall` 钩子 | 高 | 包含独立安装脚本，市场不会自动执行，需您审阅后手动决定 | 

#### 风险分级与确认门禁

* **安全（Low）**：仅包含 `SKILL.md`、Rules、文档或静态资源，未命中任何中/高风险规则 → 弹出简洁权限摘要卡片，一键点击“确认安装”。

* **中风险（Medium）**：包含 `mcp_config.json` / `sidecar.json` / `hooks.json`，但未命中高危特征 → 展示结构化权限清单（列出每个命令、触发时机、目标目录），点击“信任并安装”。

* **高风险（High）**：命中任意 `RISK_*` 规则或属于 `patch` 补丁专区 → 红色警示卡片，逐条展示**命中文件路径、行号、匹配摘要与风险说明**，要求勾选“我已查看风险项并自行承担后果”后才解锁安装按钮；若含安装脚本，仅完成文件落盘与命令预览，**不自动执行**。

### 4.3 安装、侧载、启停与卸载（Phase 1）

#### 安装状态机

`NotInstalled → Downloading → Scanning → PendingConfirm → [BackingUp] → Installing → Installed / Failed(RolledBack)`

* 任一步骤失败均必须回滚临时目录，确保目标目录不残留半成品文件。

* 写入目标目录时采用**同分区临时目录 + 原子重命名**（或先备份旧目录再替换），避免 Windows 跨盘符 `EXDEV` 错误。

#### 安装目录映射与冲突处理

| 扩展形态 | 目标目录 | 目录名规则 | 
| ----- | ----- | ----- | 
| 标准插件（含 `plugin.json`） | `~/.gemini/config/plugins/<dir>/` | 优先取 `plugin.json` 的 `name`（做合法目录名清洗），否则取仓库名 | 
| 独立 Skill（仅含 `SKILL.md`） | `~/.gemini/config/skills/<dir>/` | 取 Skill 名称或目录名 | 
| 独立 Sidecar（仅含 `sidecar.json`） | `~/.gemini/config/sidecars/<dir>/` | 取 Sidecar 名称或仓库名 | 
| 补丁类（`patch`） | `~/.agy-market/patches/<dir>/`（仅存放源码与快照，不直接覆盖客户端） | 取插件 ID | 

* **同名目录冲突处理**：若目标目录已存在且不在 `~/.agy-market/installed.json` 中（说明用户曾手动安装），**禁止静默覆盖**，弹窗提供三个选项：`覆盖安装（先备份原目录）`、`取消`、`查看原目录路径`。

* **文件被占用处理（Windows 重点）**：若目标插件的 MCP/Sidecar 进程正在运行导致目录重命名或删除报 `EBUSY` / `EPERM`，捕获错误并提示用户“该插件进程正在运行，请先在 Antigravity 中停用该插件或重启后再重试”，不遗留脏状态。

#### GitHub URL 侧载（Sideload）

* 支持输入以下格式：

  * `https://github.com/owner/repo`

  * `https://github.com/owner/repo/tree/<branch>/<subdir>`（适配 Monorepo 中单个 Skill/Plugin 子目录）

  * `owner/repo` 简写

* 自动识别内部结构优先级：`plugin.json` → `sidecar.json` → `SKILL.md` → `.claude-plugin/plugin.json`（Phase 2 触发转换）→ `gemini-extension.json`（Phase 2 触发转换）；若全部未命中，明确报错并列出仓内顶层文件供用户确认是否需要指定子目录。

* 侧载必须走**完全相同的下载校验 + 静态安全扫描 + 确认门禁**流程。

#### 安装后生效引导矩阵

安装或卸载完成后，不静默假设立即生效，而是根据宿主探测结果给出精确动作：

| 扩展类型 | 生效机制 | UI 引导动作 | 
| ----- | ----- | ----- | 
| 独立 Skill | Antigravity 下一轮对话自动加载 | 提示“已安装，下一轮对话即可直接使用” | 
| 标准 Plugin / MCP / Sidecar（本机有 `agy` CLI） | 可调用 `agy plugin validate` 校验，提供 `enable/disable` 快捷操作或提示重启 | 展示校验结果 + 启用/重启引导 | 
| 标准 Plugin / MCP / Sidecar（本机无 `agy` CLI） | 需通过宿主界面启用或重启 | 展示可点击/可复制的 `customization://<dir>` 引导提示与重启说明 | 

### 4.4 多路 GitHub 网络加速与载荷校验（Phase 1）

1. **四级回退顺序**（可在设置页调整顺序或开关）：

   1. 用户自定义 HTTPS 代理前缀（若已配置）

   2. 直连 GitHub（`api.github.com` / `codeload.github.com` / `raw.githubusercontent.com`）

   3. 内置加速镜像池（Tarball/Release 镜像 + `jsDelivr` 静态资源回退）

   4. 本地磁盘缓存（仅适用于 `catalog.json` 与 README/图标等只读资产）

2. **载荷合法性校验（防代理劫持返回伪 200 HTML）**：

   * JSON 接口：必须校验 `JSON.parse` 成功且包含预期关键字段（如 `schemaVersion`）。

   * Tarball / Zip：校验响应头与前 4 字节 Magic Bytes（`.tar.gz` 为 `1f 8b`，`.zip` 为 `50 4b 03 04`），拒绝 `text/html` 响应。

3. **超时与熔断**：

   * 单源建立连接超时 `5s`，完整下载超时 `30s`（大包可放宽至 `60s`）。

   * 某个镜像源连续失败 3 次后自动标记为冷却状态 `10 分钟`，避免每次请求都重复撞墙拖慢体验。

### 4.5 统一更新中心（Phase 2）

* **低限流检测策略**：

  * 市场内已收录的插件：直接比对本地 `installedCommitSha` / `installedVersion` 与最新 `catalog.json` 中的 `latest.commitSha`，**0 次 GitHub API 调用**即可完成全部更新检测。

  * 用户侧载的非收录仓库：按需调用 GitHub Commits/Releases API，支持用户可选填 GitHub PAT 将限额从 60 次/小时提升至 5000 次/小时。

* **变更与风险增量对比（What Changed + Risk Diff）**：

  * 展示上游 Release Notes 或最近 10 条 Commit 摘要。

  * 更新前必须重新执行静态安全扫描，并重点高亮**风险等级上升或新增权限**（例如旧版本无 `hooks.json`，新版本新增了 `hooks.json`）。

* **批量更新容错**：支持单选更新与“全部更新”；批量更新按串行或低并发（`<= 2`）执行，遇到风险等级升高的条目自动暂停该条等待人工确认，不阻塞其他安全条目的更新。

### 4.6 备份、恢复与高危快照（Phase 2）

1. **清单导出与恢复（Backup & Restore）**：

   * 导出标准化 `backup-manifest.json`，记录每个已装项的 `id`、`repoUrl`、`branch`、`subdir`、`commitSha`、`type`、`installDirName`。

   * 导入时先执行 **Dry-Run 差异预览**：区分“已安装且版本一致（跳过）”、“已安装但版本不同（可选更新）”、“未安装（待安装）”，确认后统一走扫描安装流。

   * 云同步：支持 **GitHub Private Gist** 与 **WebDAV**；同步凭据不以明文硬编码在导出清单中，并提供明确的“仅本地导出 / 云端同步”切换。

2. **高危补丁快照与无损还原**：

   * 安装补丁前强制对即将修改的目标文件/目录做增量拷贝至 `~/.agy-market/snapshots/<id>/<ts>/`，并记录每个文件的原始路径与 SHA-256。

   * 还原时先校验当前目标文件是否与“打补丁后的哈希”一致：若一致则直接无损还原；若不一致（说明 Antigravity 客户端自身已升级），弹窗提示“检测到客户端已更新，强行覆盖旧快照可能导致异常”，防止误毁新版本客户端。

### 4.7 跨生态插件自动转换器（Phase 2）

| 源生态格式 | 识别依据 | 自动转换映射规则 | 安装前需明示的未兼容项 | 
| ----- | ----- | ----- | ----- | 
| **Claude Code 插件** | `.claude-plugin/plugin.json` | 生成合规 `plugin.json`；将 `hooks/hooks.json` 规范映射至根目录 `hooks.json`；保留 `skills/` 与 `mcp_config.json`（转换路径变量） | Claude 专属生命周期事件名或专有工具名无法自动生效，列出具体条目 | 
| **Gemini Extension** | `gemini-extension.json` | 映射名称、描述、上下文文件与 MCP 服务器配置至 `plugin.json` + `mcp_config.json` | 非标准扩展字段与 CLI 专属参数在转换报告中标注忽略 | 
| **通用 Skill 仓库** | 根目录或子目录存在 `SKILL.md` | 自动识别为独立 Skill 落盘至 `~/.gemini/config/skills/<dir>/`，或包装为轻量标准插件 | 若引用了相对路径外的依赖脚本，提示用户核对路径 | 

### 4.8 对话内 `/find-plugin` 与 AI 联动（Phase 3）

* **最小化上下文污染**：仅向大模型暴露 1 个轻量只读工具 `search_catalog_for_agent`（返回精简字段：`id`、`displayName`、`summary`、`category`、`type`、`riskHint`、`stars`，单次上限 8 条），所有安装/卸载/扫描工具依然保持 `visibility: ["app"]`。

* **闭环体验**：用户在对话输入 `/find-plugin 找一个预览 PDF 和看 Token 消耗的插件` → 伴生 `skills/find-plugin/SKILL.md` 引导 Agent 调用 `search_catalog_for_agent` → 通过 MCP App 的 `inline` 入口渲染 1\~3 张紧凑推荐卡片 → 用户点击卡片上的“安全扫描并安装”直接调起本地扫描确认流。

* **商店内 AI 搜索开关**：顶部搜索框默认纯本地检索（0 Token），提供显式开关“AI 语义搜索（消耗 Token）”，开启前明确提示。

## 5. 技术架构与接口契约细化

### 5.1 MCP Server 工具契约设计（Tool Contract）

| Tool 名称 | `_meta.ui.visibility` | 入口/调用方 | 核心入参 | 返回摘要 | 副作用 | 
| ----- | ----- | ----- | ----- | ----- | ----- | 
| `open_market` | `["model", "app"]` | `global` / `aux_pane` | `{ tab?, query?, category? }` | 返回 `ui://market/app.html` 视图 | 无 | 
| `search_catalog_for_agent` | `["model", "app"]` | `inline`（Phase 3） | `{ query, category?, limit? }` | 精简候选插件列表 + 内联卡片视图 | 无 | 
| `catalog_list` | `["app"]` | 前端 UI | `{ forceRefresh? }` | 全量/缓存 `catalog.json` + 同步时间与来源状态 | 更新本地缓存 | 
| `catalog_readme` | `["app"]` | 前端 UI | `{ id, repoUrl, branch, subdir? }` | 清洗后的 Markdown/HTML 文本 | 无 | 
| `asset_proxy` | `["app"]` | 前端 UI | `{ url }` | `{ dataUri, mimeType }`（解决 CSP 与国内裂图） | 写入本地图片缓存 | 
| `installed_list` | `["app"]` | 前端 UI | `{}` | 本机所有已装扩展（区分市场纳管 vs 外部手动安装） | 只读 | 
| `install_prepare` | `["app"]` | 前端 UI | `{ source: catalogId | githubUrl }` | `{ jobId, detectedType, conversionReport?, scanReport }` | 仅写入 `tmp/` | 
| `install_commit` | `["app"]` | 前端 UI | `{ jobId, acceptRisk, conflictPolicy? }` | `{ success, targetPath, activationGuide }` | 落盘 + 更新 `installed.json` | 
| `install_cancel` | `["app"]` | 前端 UI | `{ jobId }` | `{ cleaned: true }` | 清理 `tmp/<jobId>` | 
| `uninstall_item` | `["app"]` | 前端 UI | `{ id, restoreSnapshot? }` | `{ success, activationGuide }` | 删除目标目录/还原快照 | 
| `updates_check` | `["app"]` | 前端 UI | `{ ids? }` | 可更新列表 + What Changed 摘要 | 只读 | 
| `backup_export` / `backup_import` | `["app"]` | 前端 UI | `{ target: file | gist | webdav, dryRun? }` | 清单内容或 Dry-Run 差异报告 | 读/写备份 | 
| `settings_get` / `settings_set` | `["app"]` | 前端 UI | `{ proxyPrefix?, mirrors?, language? }` | 更新后的设置对象 | 写入 `settings.json` | 

### 5.2 前端单文件打包、主题同步与 CSP 策略

* **单文件打包**：使用 React + Vite + `vite-plugin-singlefile` 将 JS/CSS/内联 SVG 打包为单个 `dist/app.html`，CI 中强制校验产物体积 `< 8 MiB`（为 10 MiB 上限留足余量）。

* **自适应三形态布局**：

  * 通过容器宽度断点自动适配 `global`（`>= 900px`，左侧导航 + 多列网格 + 右侧抽屉）、`aux_pane`（`320px ~ 899px`，顶部精简 Tab + 单列流）与 `inline`（高度受限的紧凑推荐卡）。

* **主题同步**：接入宿主主题同步机制（`useHostStyles`）映射 CSS Variables，确保亮色/暗色模式与 Antigravity 宿主视觉一致。

* **CSP 与图片加载**：不依赖在 CSP 中放开大量外部图床域名，而是由后端 `asset_proxy` 经多路回退下载后返回 `data:` URI 并做本地磁盘缓存，既满足严格 CSP，又根治国内 GitHub 图标裂图问题。

### 5.3 宿主只读桥接策略（`agy-bridge.ts`）

严格遵守**只读不写 `config.json`** 的红线，盘点本机已装扩展时按以下降级链路执行：

1. **优先**：只读调用本机 Language Server 的 `GetAllPlugins` 接口（若可发现并连通），获取宿主认可的精确启用状态。

2. **次选**：探测 `PATH` 中的 `agy` CLI（如执行 `agy plugin list` / `agy plugin validate`）。

3. **兜底**：直接只读遍历 `~/.gemini/config/plugins/`、`~/.gemini/config/skills/`、`~/.gemini/config/sidecars/`，并与 `~/.agy-market/installed.json` 合并展示（非市场安装项标记为“外部手动安装”，支持查看与跳转，默认不自动接管更新）。

### 5.4 跨平台文件系统兼容性规范（Windows / macOS / Linux）

* **零外部 Shell 依赖**：下载与解压全部使用 Node.js 20+ 原生 `fetch` 与流式解压库（如轻量纯 JS/TS tar/zlib 解析，零原生 C++ 编译依赖），不强依赖本机 `git`、`bash`、`tar` 命令。

* **Windows 路径与权限**：

  * 统一使用 `path.join` / `os.homedir()` 处理路径，兼容用户名含空格或中文的场景；

  * 避免使用需要管理员权限的 `symlink`，统一采用真实目录原子复制/替换，确需链接时降级为 NTFS `junction`；

  * 清理临时目录与卸载目录时处理只读文件位与 `EBUSY` 重试（指数退避 3 次，失败则给出清晰占用提示）。

## 6. 云端索引管线细化（`registry`）

### 6.1 采集源与去重合并优先级

1. **人工精选源（`sources.json`）**：最高优先级，定义核心高质量仓库、分类与推荐权重。

2. **人工覆写层（`overrides/<id>.json`）**：补充高质量中文名称/简介、修正分类、标注官方兼容说明或高危提示，避免上游 README 不规范导致展示混乱。

3. **社区聚合列表**：定时解析 `awesome-antigravity-plugins`、`wycocoyu/antigravity-plugin-market` 等公开索引源。

4. **GitHub Topics 自动发现**：按约定 Topic 与最低 Star 门槛增量发现新仓库，进入待审核或自动收录队列。

### 6.2 自动化质量校验门槛（`build-catalog.mjs`）

* 仓库可访问且非空，归档仓库自动标记 `status: "archived"` 而非静默删除。

* 必须至少命中一种可识别结构（`plugin.json`、`sidecar.json`、`SKILL.md`、`.claude-plugin/plugin.json`、`gemini-extension.json` 或在 `overrides/` 中显式声明为 `patch`）。

* 产出双份文件：`catalog.json`（完整索引）与 `catalog.min.json`（去除了长字段，供快速首屏与 Agent 搜索），同时发布 `sha256sums.txt` 校验文件。

## 7. 开发前待验证前提与关键决策清单

在正式编码进入 M2 前，建议先在本地 Antigravity 环境中快速验证以下 4 个宿主前提，并敲定 3 个产品决策：

### 7.1 需在 M2 实测验证的宿主机制

1. **三入口渲染表现**：实测 `_meta["com.google.antigravity/ui"].entrypoints` 同时声明 `global`、`aux_pane`、`inline` 时，左侧栏图标、右侧栏宽度与聊天内联卡片的真实交互行为。

2. **`ui://` CSP 与 Data URI 支持**：确认单文件 HTML 通过 `postMessage` JSON-RPC 调用 `asset_proxy` 返回 `data:image/...` 是否被默认 CSP 允许。

3. **`GetAllPlugins` 与 `agy` CLI 可用性**：在当前 Windows 桌面端环境下确认 `agy` CLI 是否在 `PATH` 中，以及 Language Server 只读接口的实际访问方式。

4. **工具可见性隔离**：实测 `_meta.ui.visibility = ["app"]` 是否在当前 Antigravity 版本中严格对大模型隐藏。

### 7.2 需您拍板的产品与工程决策

1. **项目命名**：是否正式定名为 `agy-market`（展示名：`Antigravity 社区插件市场` / `AGY Market`）？

2. **仓库结构**：是否确认在 `d:\antigravity\market` 采用 **Monorepo（`plugin` + `registry` + `shared`）** 起步？

3. **MVP 首批收录边界**：M1 是否先聚焦 3 类核心来源（`awesome-antigravity-plugins`、`wycocoyu/antigravity-plugin-market` 与人工精选高星 Skills），暂缓开启 GitHub Topics 全量自动抓取？

## 8. 实施路线图与验收标准（DoD）

| 里程碑 | 核心目标 | 验收标准（Definition of Done） | 预计周期 | 
| ----- | ----- | ----- | ----- | 
| **M1：索引数据基座** | 搭建 `packages/shared` 与 `packages/registry`，跑通聚合脚本与 GitHub Action | 自动产出合法 `catalog.json`（含去重、分类、基础风险标注与校验和）；单测覆盖 Schema 校验与异常仓库降级 | 2\~3 天 | 
| **M2：插件骨架与 MCP App 壳** | 搭通 `plugin.json` + Node MCP Server + React/Vite 单文件前端 | 在本地 Antigravity 成功加载插件；`global` 与 `aux_pane` 双入口正常打开；亮暗主题同步；本地列表检索 `< 50ms` | 2\~3 天 | 
| **M3：核心引擎（下载/扫描/安装/卸载）** | 完成 `network`、`scanner`、`installer`、`state`、`agy-bridge` | 四路网络回退与载荷校验通过单测；高/中/低风险样本 100% 准确分级；Windows/POSIX 安装卸载与失败回滚通过冒烟测试；绝不触碰 `config.json` | 4\~5 天 | 
| **M4：护城河功能与发布** | 完成更新中心、备份恢复、高危补丁快照、跨生态转换、`/find-plugin` Skill | 支持 GitHub URL 侧载与跨生态转换报告；补丁快照可无损回滚且能识别客户端升级；补齐中英双语与 README 文档后发布 v0.1.0 | 3\~4 天 | 
