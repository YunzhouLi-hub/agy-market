# AGY Market

**专为 Google Antigravity 打造的「应用内社区插件市场」**（MCP App + Node.js MCP Server + 伴生 Skill）。

- 仓库地址：[https://github.com/YunzhouLi-hub/agy-market](https://github.com/YunzhouLi-hub/agy-market)
- 完整需求与技术规格：[docs/PRD.md](./docs/PRD.md)

## 核心特性（Phase 1 – Phase 3 全量实现）

1. **零额外客户端与三形态自适应 UI**：标准 Antigravity 插件，支持左侧栏全屏（`global`）、右侧辅助栏（`aux_pane`）与 `/find-plugin` 聊天内联推荐卡（`inline`），内置中英双语切换与宿主暗/亮主题同步。
2. **日常操作 0 Token 消耗**：目录浏览、本地筛选、README 预览、静态安全体检、安装卸载、更新检测与云同步全部通过 `_meta.ui.visibility: ["app"]` 直连本地后端；仅用户主动触发 `/find-plugin` 或开启 AI 语义搜索时调用轻量模型工具。
3. **九大静态安全规则 + 冲突保护 + 补丁快照无损回滚**：先下载至独立隔离目录 `~/.agy-market/tmp/`，拦截 Zip-Slip 与符号链接逃逸，输出 `Low / Medium / High` 风险报告与命令清单；严格只读宿主环境，**永不写入 `~/.gemini/config/config.json`**。
4. **国内网络开箱可用**：四级回退（自定义代理前缀 → 直连 → 内置镜像/jsDelivr → 本地缓存）、HTTP 200 HTML 劫持拦截、失败熔断与本地图床代理缓存。
5. **跨生态转换与云端备份同步**：自动转换 Claude Code（`.claude-plugin/plugin.json`）与 Gemini Extension（`gemini-extension.json`）并明示未兼容项；支持本地 JSON Dry-Run 导入导出、GitHub Private Gist 与 WebDAV 云同步。
6. **零外部运行时依赖**：纯 Node.js（>= 18.18 / 推荐 20+）构建，Windows / macOS / Linux 开箱即用。

## 快速开始

### 1. 构建、校验与单元测试

```bash
npm run build
npm run validate
npm test
```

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
