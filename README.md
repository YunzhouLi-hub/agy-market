# AGY Market

**专为 Google Antigravity 打造的「应用内社区插件市场」**（MCP App + Node.js MCP Server + 伴生 Skill）。

- 仓库地址：[https://github.com/YunzhouLi-hub/agy-market](https://github.com/YunzhouLi-hub/agy-market)
- 完整需求与技术规格：[docs/PRD.md](./docs/PRD.md)

## 核心特性

1. **零额外客户端与 SEP-1865 三形态自适应 UI**：标准 Antigravity 插件，基于 `@modelcontextprotocol/ext-apps` 单文件构建（`esbuild` 内联打包），支持左侧栏全屏（`global`）、右侧辅助栏（`aux_pane`）与 `/find-plugin` 聊天内联推荐卡，内置完整中英双语切换与宿主暗/亮主题变量同步。
2. **日常操作 0 Token 消耗**：目录浏览、本地筛选、安全 Markdown README 渲染（含 `asset_proxy` 图片代理）、静态安全体检、安装卸载、一键更新队列与云同步全部通过 `_meta.ui.visibility: ["app"]` 直连本地后端；仅用户主动触发 `/find-plugin` 时调用轻量模型工具。
3. **九大静态安全规则 + 冲突保护 + 补丁快照无损回滚**：先下载至独立隔离目录 `~/.agy-market/tmp/`，拦截 Zip-Slip 与符号链接逃逸，输出 `Low / Medium / High` 风险报告与命令清单；严格只读宿主 `GetAllPlugins` 与目录状态，**永不写入 `~/.gemini/config/config.json`**。
4. **国内网络开箱可用**：四级回退（自定义代理前缀 → 直连 → 内置镜像/jsDelivr → 本地缓存）、HTTP 200 HTML 劫持拦截、失败熔断与本地图床代理缓存；侧载仓库支持 `main` / `master` 分支自动回退。
5. **120+ 真实社区索引与跨生态转换**：每日从 `awesome-antigravity-plugins`、`wycocoyu/antigravity-plugin-market` 及精选源自动聚合；支持 Claude Code（`.claude-plugin/plugin.json`）与 Gemini Extension（`gemini-extension.json`）自动转换，及本地 JSON / GitHub Private Gist / WebDAV 云同步。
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

该脚本会自动把独立可运行的插件与内置种子索引安装到 `~/.gemini/config/plugins/agy-market/`，完成后打开 `customization://agy-market` 或重启 Antigravity 即可使用。

### 3. 社区投稿与校验

欢迎通过 [Submit Plugin Issue 模板](./.github/ISSUE_TEMPLATE/submit-plugin.yml) 提交插件，作者也可在本地先运行校验脚本：

```bash
npm run validate:submission -- path/to/submission.json
```
