<div align="center">

<img src="packages/plugin/assets/logo.svg" alt="AGY Market Logo" width="80" />

# AGY Market

**Antigravity 应用内社区扩展市场**

离线扩展目录、个性化推荐、已有扩展一键纳管、安装前静态体检、快照回滚与多路加速

[![Version](https://img.shields.io/badge/Version-v0.2.5-3b82f6?style=flat-square)](packages/plugin/plugin.json)
[![CI](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml/badge.svg?style=flat-square)](https://github.com/YunzhouLi-hub/agy-market/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-10b981?style=flat-square)](LICENSE)
[![Catalog](https://img.shields.io/badge/Catalog-latest-0ea5e9?style=flat-square)](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest)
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
| **多源生态转换** | 聚合 37+ 社区源、Cline 市场、Templates、MCP Registry 与 Open VSX | 自动转换 Claude Code / Cursor 插件与 Gemini Extension 为 Antigravity 格式 |
| **网络与云同步** | 自定义代理 / 直连 / 多镜像 + 图标与预览图缓存（默认 300 MiB，可设为 50–2048 MiB） | 支持 JSON Dry-Run 导入导出、GitHub Private Gist 与 WebDAV 同步 |

---

<a id="已装纳管"></a>

## 本机已安装扩展纳管

在安装 AGY Market 之前通过其他方式或手动放入本机目录的扩展与 Skills，无需重新下载即可直接纳入统一管理：

1. **自动只读盘点与匹配**：启动时只读扫描 `.gemini/config/plugins`、`.gemini/config/skills`、`.agents/skills`、`.gemini/config/sidecars` 与 `.agy-market/patches`，自动解析 `plugin.json`、`SKILL.md` Frontmatter 与 `.git/config` 仓库信息，并与 `13,195+` 社区目录自动匹配。
2. **按类型接入与更新**：在「已安装」页切换 **「插件」** 或 **「Skills & MCP」**，每组可独立筛选和翻页。点击 **「接入本组全部」** 或卡片上的 **「接入管理」**，即可运行本地静态体检并保存纳管记录。
3. **统一生命周期**：纳管扩展可以查看详情、导出备份及卸载。在扩展卡片点击 **「确认来源」**，核对仓库、分支和子目录后开启更新。旧版纳管记录也需确认一次。
4. **接入其他本机 Agent 的扩展**：默认列表显示 Antigravity 全局扩展。点击 **「扫描本机扩展」**，勾选兼容项后点 **「接入所选」**。Skill 和原生插件用 Antigravity 的全局发现清单引用原目录，独立 MCP 只新增连接定义。重名、格式不兼容或含凭据的条目会提示处理原因。

在 **「更新与诊断」** 中，使用 **「检查 AGY Market 版本」** 查询市场本身的正式版。扩展更新支持逐项扫描、批量更新和跳过指定版本或提交。在 **「已安装」** 页开启自动检查后，后台约 30 秒后首次检查，此后按设置的 1、3、6、12 或 24 小时周期检查。AGY Market 的 MCP 服务运行期间，关闭市场页面仍会检查；退出 Antigravity 或停止 MCP 后不运行，服务恢复后继续持久化的调度。此功能默认关闭，只提醒，不自动安装扩展。页面显示上次成功、下次检查及失败原因，提醒的已读状态按安装记录与目标版本保存。批量更新逐项执行安装前体检，需人工确认的扩展保留在列表中。检查失败保留已知更新，重新核验成功后才恢复该项更新操作。

普通扩展在下载前创建持久安装任务。**「安装任务」** 可查看真实传输字节、下载/校验/扫描/安装阶段及失败原因；总大小未知时不显示虚构百分比。「稍后查看」或关闭页面会保留后台任务，「取消任务」会停止下载。重新打开页面可继续查看待确认报告，失败或中断后可重新扫描。落盘事务开始后不能取消，以保证完整安装或回滚。服务重启会恢复任务记录，未完成的下载标记为中断，不会自动继续安装。

安装完成会分别显示文件落盘结果与宿主加载状态。入口文件检查和 `agy plugin validate` 通过仅表示包校验通过；当前宿主接口没有提供运行成功回执，因此显示 **「宿主加载：未确认」**。市场不为检测加载状态而执行第三方插件或 MCP 服务；实际启动错误仍需查看 Antigravity 对应服务日志。

社区扩展更新会先备份旧版，再保留根目录 `config.json`、`.env`/`.env.*`（不含 example/sample/template）以及 `data/` 下的文件。安装包之外的额外文件也会保留，并列出供用户确认。本地修改过的程序文件或新版包与本地文件冲突时，会停止并显示冲突路径。旧安装没有文件归属记录时，同名程序文件仍会更新，额外文件须确认后保留；完整旧版备份存于扩展目录旁的 `.agy-extension-updates`。

全局安装的 AGY Market 在 MCP 服务运行时每 30 分钟检查一次正式版，关闭市场页面后仍会检查。打开页面后可以点击顶部的 **「立即更新」** 热更新，或点击 **「明天提醒」** 将该版本的提醒推迟 24 小时。**「设置与备份」** 中的 **「自动更新 AGY Market 正式版」** 默认关闭。开启后，支持后台切换的新版 MCP 服务可在页面关闭时安装更新。第三方扩展的更新设置独立。

**「更新与诊断」** 显示检查来源、时间和失败原因。检查结果保存在本机，失败后 5 分钟内重试。手动检查和安装前的版本复核会跳过结果缓存。安装包经 SHA-256 校验后，后台保留 MCP 连接并切换运行进程，市场页面自动加载新版。旧版本备份和安装日志位于插件目录旁的 `.agy-market-self-update`。渠道返回更旧版本时保留上次确认的新版，点击 **「重新检查版本」** 核实后再安装。版本缓存损坏时自动重新查询并显示重建提示。各渠道独立遵守限流时间。安装前重新确认的版本会同步到本机缓存。未开启签名时，清单缺失、版本不同、版本回退或校验值冲突时，市场会同时查询 GitHub API 和官方校验文件，核对最高正式版。下载前还会核对指定版本的校验文件。同一版本的安装包校验值不一致时，市场会暂停安装并提示重新检查，直到冲突来源的校验值一致或确认更高版本。

### 市场发布渠道

正式版默认从 GitHub Release 和 `release-channel` 分支读取 `latest.json`。维护者可用 `node scripts/release-channels.mjs keygen <仓库外的绝对文件路径>` 生成 Ed25519 密钥，将命令输出的公钥设置为 GitHub Actions 变量 `AGY_RELEASE_PUBLIC_KEY`，将文件内容设置为密钥 `AGY_RELEASE_PRIVATE_KEY`。启用后须保留原密钥对。签名发布可按需配置以下渠道。

| 渠道 | Actions 变量 | Actions 密钥 |
| --- | --- | --- |
| npm 和 npmmirror | `AGY_NPM_PACKAGE`，使用有发布权限的包名 | `NPM_TOKEN` |
| Cloudflare R2 | `AGY_CDN_ORIGIN`，填写 HTTPS 自定义域名且末尾不加斜线，另设 `R2_ACCOUNT_ID` 和 `R2_BUCKET` | `R2_ACCESS_KEY_ID` 和 `R2_SECRET_ACCESS_KEY` |

---

<a id="安装与使用"></a>

## 安装与使用

正式版 ZIP 随包提供打包时最新的[公开目录](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest)。首次打开可离线浏览和搜索插件、主题、Skill 和 MCP。安装扩展时仍需联网下载。后续目录更新可独立同步，无需升级市场。下方的本地开发安装使用仓库自带的目录。

### 版本与环境要求

- **当前版本**：`v0.2.5`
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
- 首次安装后在 Antigravity 的「自定义扩展 / 已安装」中确认插件是否出现。文件落盘和静态校验通过不等于宿主已加载；没有运行回执时，市场显示“加载状态未确认”。
- 通过市场内的正式版自更新时，MCP supervisor 保持连接，校验安装包并切换运行进程，页面随后自动加载新版。手动覆盖开发构建时需要重新加载对应 MCP 服务；两种更新方式的验收流程见下方。

---

<a id="配置说明"></a>

## 配置说明

- **下载线路**：README 与图标可按「设置与备份」中的顺序使用代理和镜像。云端索引通过 HTTPS 直连下载。安装通过 GitHub 直连固定提交并逐文件核对 Git 对象哈希。
- **社区索引同步**：日常浏览使用离线或缓存索引。投稿合入后和每 6 小时的定时任务都会独立运行安装核验并更新 `catalog-latest`。核验从每批 64 项、4 个隔离任务开始，按耗时、积压和限流调整，每批最多 96 项、6 个并发任务。耗时和请求额度允许时每轮最多处理 6 批。首次核验与到期重试合计达到 700 项时暂停新增候选。积压主要来自复核时，仍为新条目保留有限名额。GitHub 主题、DSH 和内置目录均参与筛选，只有通过安装与兼容性核验的候选才能新增到公开目录。展开「队列与分区变化」可查看等待时间、结果复用、分区净增和核验覆盖。待复核项目可通过「补交材料」进入投稿目录。官方核验报告保留最近 8 轮统计和本轮完整明细。
- **目录信息刷新**：官方目录按生成时间选择有效快照。页面返回前台会检查过期状态，同步失败后保留可用目录，15 分钟后可自动重试，也可手动刷新。诊断页列出最近成功同步、最近尝试和重试时间。仓库信息使用持久游标覆盖全目录，优先照顾近期更新及过期项目。卡片显示信息来源和时间；刷新失败保留上次成功信息并显示原因。Star 等统计可刷新，已核验安装仍固定在通过校验的提交。
- **功能介绍与兼容依据**：作者可投稿功能说明、截图和兼容要求；目录从核验提交的 README 提取安全预览。没有 Antigravity 关键词的项目也能凭清单和实际入口进入核验。页面区分作者声明与静态安装证据；静态核验通过不等同于已在宿主运行。
- **功能分类与卡片**：发现插件按界面、用量、模型、会话、记忆、开发、网页、多媒体、文档、集成、远程、安全和工作流分类。卡片展示已知版本、作者提供的截图及兼容性依据，未发布版本的项目显示分支。
- **DSH Market 兼容扩展**：在相应分区搜索 `dsh-market` 可找到从 [DSH Market](https://dshmarket.com/) 精选的原生插件、可适配插件和独立 Skills。目录定时检查清单与子目录，安装前仍校验 GitHub 提交并生成安全体检报告。

维护 DSH 来源时，把已核对的仓库、分支、清单路径和介绍录入 `packages/registry/sources.json` 的 `dshCompatibility`。日常目录构建会重新核对该清单。需要在现有目录上重建去重结果及已审条目时，运行 `node packages/registry/scripts/build-catalog.mjs --apply-overrides --refresh-dsh`。
- **凭据与快照**：GitHub PAT 仅发送到 GitHub 官方 API，设置页面只显示保存状态。补丁快照限于 Antigravity 应用目录。便携版可在启动 MCP 服务时设置 `AGY_MARKET_PATCH_ROOTS`，以本机绝对目录替换默认列表。多个目录在 Windows 用分号分隔，在 macOS 或 Linux 用冒号分隔。
- **体检与还原**：体检列出未扫描的随包依赖等覆盖限制，此类安装或更新需单独确认。补丁完成后可记录改后哈希，普通还原只覆盖当前哈希与该记录一致的文件。
- **WebDAV 备份**：填写最终的 HTTPS 文件地址，将用户名和密码填入各自的字段。每次请求限时 15 秒，上传和下载的备份上限为 4 MiB。服务器返回重定向时，需要改填最终地址。
- **恢复清单**：「设置与备份」先预览，再按备份中的固定提交及子目录恢复；旧备份缺少这些信息、来源未确认或本机来源冲突时，会列出原因，不自动安装最新版本。恢复清单不包含插件配置、数据文件或凭据，请单独保管这些内容。
- **恢复队列**：队列保存在本机，关闭页面暂停后续派发，已启动的下载继续由任务中心管理。重新打开设置可继续恢复、重试失败项或取消剩余任务；需要风险确认时打开同一份体检报告。页面分别显示已落盘、失败、待确认、未处理和取消数量，安装落盘不代表宿主已加载。
- **分组备注**：新备份包含空分组及个人备注，按实际来源匹配；换路径后能唯一确认来源时可恢复。未知来源、多个候选或本机已有不同备注时不覆盖，并列出原因。Gist 已上传但本机 ID 保存失败会明确报告已上传的 ID，避免误以为备份完全失败而重复创建。
- **插件投稿**：通过 [社区投稿目录](./packages/registry/submissions/README.md) 添加一个 JSON 文件并提交 PR。CI 核验固定 GitHub 提交并在临时目录试装。自动发现也走同一安装流程，验证通过后才加入公开目录。

## 任务、分组与版本回退

- 「更新与诊断」集中显示安装任务、市场自更新状态和当前保留的扩展更新/回退备份。可重新打开安装任务查看、取消或重试；提交文件期间不可取消。任务摘要保留近期 50 个完成任务和全部进行中任务，备份历史不是永久审计记录。
- 「已安装」中的管理入口可以保存个人分组、备注，并按分组筛选。信息单独保存在市场配置目录，普通版本更新保留；安装路径或实际来源变化时不沿用旧备注。当前连接没有经过验证的宿主启停接口，页面提供宿主手动操作位置，不显示虚假的启停开关。
- 回退先预览版本与本地文件保留列表，再明确确认。预览有效期 30 分钟，提交前重新核对当前安装、备份、暂存摘要及归属。回退保留当前配置、数据和额外文件，不恢复已删除的旧数据；程序文件被修改或发生路径冲突时停止并报错。缺少历史文件清单的旧备份只能人工恢复。
- 「设置与备份」可以将每个扩展的备份保留数设为 1–20，默认 3。下次成功更新或回退后清理超额且已验证的完成备份；有效回退预览、未恢复事务及损坏备份不会自动删除，因此遇到这些情况可能暂时超出上限。
- 「导出诊断报告」下载本地 JSON，包含版本、任务阶段、包校验问题代码、线路种类与冷却状态。只导出允许的字段，不包含备注、配置、凭据、本地路径或原始错误文本。包校验失败与宿主加载回执分别记录；不能获得宿主回执时保持未确认。详细错误仍需在本机任务页面和标准错误日志排查。

## 安装与自更新验收

安装依赖后运行：

```bash
npm run test:acceptance
npm run build
npm run validate
```

`test:acceptance` 使用临时配置目录、测试安装包、回环 HTTP 和隔离 Node 子进程，覆盖下载进度、取消后重试、重开任务、配置保留、备份回退、摘要拒绝、Windows 文件占用恢复、同一 MCP 连接切换新版和页面自动刷新。它不修改日常安装目录，不执行第三方插件，且不等同于真实 Antigravity 交互验收。Windows 需要允许子进程、回环端口和 junction 的运行环境；检查测试输出中的失败或跳过项目。

可重复构建的宿主测试包见 [隔离夹具说明](scripts/acceptance/README.md)，实际操作结果和已知限制见 [宿主验收记录](docs/HOST-ACCEPTANCE.md)。诊断和备份文件下载需要宿主提供 `downloadFile` 能力；当前实测 Antigravity 未提供此能力，页面会明确报错，不将下载请求当作文件已保存。

真实宿主验收请使用独立插件 ID、独立安装目录和 `AGY_MARKET_HOME_OVERRIDE` 配置目录的测试包，避免覆盖日常版：

1. 打开测试市场，记录其界面版本与 MCP 服务版本。安装一个受控样例，核对下载、体检确认、任务重开和完成回执；没有宿主运行回执时应显示未确认。
2. 升级样例后修改 `config.json` 和 `data/` 中的测试文件，在管理入口预览并回退，核对旧程序版本恢复、当前配置/数据保留，且任务历史显示回退。再改变程序文件或备份，确认回退明确拒绝覆盖。
3. 在隔离测试发布源提供目标市场包及匹配校验摘要，从旧版点击下载更新。保持 Antigravity 和 MCP 连接，不按 Ctrl+R，确认运行版本切换，页面自动显示新版，之后仍能读取目录和任务。测试源只能用于隔离包；正式更新继续使用受限的官方发布端点。
4. 分别模拟下载停滞、摘要不匹配和文件替换失败，确认取消/重试可用，旧版仍可使用或明确报告恢复路径；不把“安装包已校验”当成“新版已加载”。
5. 导出诊断报告，检查版本、阶段和错误代码准确，报告中无本机路径、个人备注或测试凭据。保存测试版本、操作步骤、结果及日志；未完成这些步骤时不得声称真实宿主验收通过。

---

## English Overview

> Full standalone English documentation: **[README.en.md](./README.en.md)**

**AGY Market** (`v0.2.5`) is an in-app community extension marketplace for **Google Antigravity** built on the SEP-1865 MCP Apps protocol with zero external runtime dependencies.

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
