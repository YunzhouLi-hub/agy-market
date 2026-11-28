# AGY Market

**专为 Google Antigravity 打造的「应用内社区插件市场」**（MCP App + Node.js MCP Server + 伴生 Skill）。

- 仓库地址：[https://github.com/YunzhouLi-hub/agy-market](https://github.com/YunzhouLi-hub/agy-market)
- 完整需求与技术规格：[docs/PRD.md](./docs/PRD.md)

## 核心特性

1. **零额外客户端与 Obsidian Liquid-Glass 三形态 UI**：标准 Antigravity 插件，基于 `@modelcontextprotocol/ext-apps` 单文件构建（`esbuild` 内联打包 `< 1 MiB`），支持左侧栏全屏（`global`）、右侧辅助栏（`aux_pane`）与 `/find-plugin` 聊天内联推荐卡，支持暗/亮主题隔离渲染与完整中英双语切换。
2. **日常操作 0 Token 消耗**：`13,000+` 社区插件/主题/MCP/Skills 全部通过 `_meta.ui.visibility: ["app"]` 在本地完成搜索、四态筛选（全部/未安装/已安装/可更新）、静态体检、安装卸载、更新风险对比与云同步；仅用户主动触发 `/find-plugin` 或开启 AI 语义搜索时调用轻量模型工具。
3. **九大静态安全规则 + `.zip`/`.tar.gz` 双格式安全解压 + 快照联动回滚**：纯 Node 零外部依赖解析 `.zip` 与 `.tar.gz`，拦截 Zip-Slip 与符号链接逃逸；默认隔离高风险构建脚本（`*.blocked`）；支持安装前快照创建、改后哈希补录（`snapshot_record_post_patch`）及卸载联动无损回滚；严格只读宿主 `GetAllPlugins` 与 `.agents/skills` / `.gemini/config/` 目录，**永不写入 `~/.gemini/config/config.json`**。
4. **国内网络开箱可用**：支持可自定义优先级的四级回退（自定义代理 / 直连 / 内置镜像 & jsDelivr / 本地缓存）、HTTP 200 HTML 劫持拦截、失败熔断与 `50 MiB` LRU 图床代理缓存；Monorepo 缺省清单时自动诊断并展示仓库顶层目录结构。
5. **13,000+ 真实多源社区索引与跨生态转换**：每日从 14 大社区聚合源（涵盖 Antigravity 生态、Anthropic 官方 Claude 插件集、MCP Servers 聚合库、Gemini CLI 扩展集与 Skill 索引库）与 GitHub Topics 自动增量发现引擎聚合；更新中心展示版本迁移、风险变化及新增权限（`addedCapabilities`）；支持 Claude Code / Gemini Extension 自动转换及本地 JSON / GitHub Private Gist / WebDAV 云同步。
6. **零外部运行时依赖**：构建产物无任何运行时 `node_modules` 依赖，纯 Node.js（>= 18.18 / 推荐 20+）跨平台开箱即用。

## 快速开始

### 1. 安装开发依赖、构建与单元测试

```bash
npm install
npm run build
npm run validate
npm test
```

> 若需联网刷新最新社区插件目录：运行 `npm run build:catalog`。

### 2. 一键安装到本地 Google Antigravity（Windows / macOS / Linux 通用）

```bash
npm run install:local
```

该脚本会自动把独立可运行的插件与内置种子索引安装到 `~/.gemini/config/plugins/agy-market/`，完成后 Antigravity 会自动发现并加载（若未立即显示可在「自定义扩展」中启用或重启一次）。

### 3. 社区投稿与校验

欢迎通过 [Submit Plugin Issue 模板](./.github/ISSUE_TEMPLATE/submit-plugin.yml) 提交插件，作者也可在本地先运行校验脚本：

```bash
npm run validate:submission -- path/to/submission.json
```
