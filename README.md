# AGY Market

**专为 Google Antigravity 打造的「应用内社区插件市场」**（MCP App + Node.js MCP Server + 伴生 Skill）。

- 仓库地址：[https://github.com/YunzhouLi-hub/agy-market](https://github.com/YunzhouLi-hub/agy-market)
- 详细需求与技术规格：[docs/PRD.md](./docs/PRD.md)

## 核心特性

1. **零额外客户端**：标准 Antigravity 插件形态，支持左侧栏全屏（`global`）、右侧辅助栏（`aux_pane`）与聊天内联卡片（`inline`）。
2. **日常操作 0 Token 消耗**：目录浏览、本地搜索、安全扫描、安装、更新、备份全部通过 `_meta.ui.visibility: ["app"]` 直连本地后端，不经过大模型；仅主动触发 `/find-plugin` 时调用轻量搜索工具。
3. **安装前静态安全体检 + 快照回滚**：先下载至独立隔离目录 `~/.agy-market/tmp/`，校验压缩包 Zip-Slip/符号链接逃逸，执行九大静态安全规则并按 `Low / Medium / High` 分级门禁确认；严格保护 `~/.gemini/config/config.json` 永不写入。
4. **国内网络开箱可用**：四级回退（自定义代理前缀 → 直连 → 内置镜像/jsDelivr → 本地缓存）、HTTP 200 HTML 劫持拦截、失败熔断与本地图床代理。
5. **零外部运行时依赖**：核心 MCP Server、安全扫描器、Tarball 解压器与单文件 UI 均基于 Node.js 原生能力构建，无需在 Windows 上折腾 `git`/`bash` 或 C++ 编译环境。

## 快速开始

### 1. 构建与运行单元测试

```bash
npm run build
npm run validate
npm test
```

### 2. 安装到本地 Google Antigravity

将 `packages/plugin` 目录整体复制到 `~/.gemini/config/plugins/agy-market/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\agy-market\`），确保本机已安装 Node.js 18.18+（推荐 Node.js 20+），然后打开 `customization://agy-market` 或重启 Antigravity 即可在左侧栏与右侧辅助栏使用。

### 3. 推送本地代码到 GitHub

本仓库已预配置 `origin` 为 `https://github.com/YunzhouLi-hub/agy-market.git`，解压后在仓库根目录执行：

```bash
git push -u origin main
```

## 目录结构

- `packages/shared`：共享类型定义、Catalog Schema 校验、GitHub URL 解析与目录名安全清洗
- `packages/registry`：云端索引种子源（`sources.json`）、人工覆写层（`overrides/`）与每日同步构建脚本
- `packages/plugin`：Antigravity 插件本体（`plugin.json`、`mcp_config.json`、Node.js MCP Server、单文件前端 UI、`/find-plugin` 伴生 Skill）
- `.github/workflows`：跨平台 CI（Ubuntu + Windows）与每日定时构建发布 `catalog.json`
