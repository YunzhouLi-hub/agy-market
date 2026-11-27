# Contributing to AGY Market

欢迎为 **AGY Market** 贡献社区插件条目、翻译覆写、安全扫描规则或代码改进！

## 1. 提交社区插件到市场目录

### 方式一：通过 GitHub Issue 模板推荐（最快）
直接填写 [Submit Plugin Issue 模板](.github/ISSUE_TEMPLATE/submit-plugin.yml)，提供 GitHub 仓库地址、插件形态与风险说明即可。

### 方式二：通过 Pull Request 收录

1. 在 `packages/registry/sources.json` 的 `curated` 中补充条目，或在 `packages/registry/overrides/<owner>__<repo>.json` 中补充高质量中英文名称与分类；
2. 本地校验提交格式是否符合 Schema：

```bash
npm run validate:submission -- path/to/submission.json
```

3. 运行离线目录构建与全量测试：

```bash
npm run build:catalog:offline
npm test
```

## 2. 本地开发与调试

```bash
npm install
npm run build
npm run validate
npm test
npm run install:local
```

* 快速调试 UI 时，可在 `mcp_config.json` 中设置环境变量 `AGY_MARKET_APP_HTML` 指向源码构建路径；
* 修改服务端逻辑后，可在 Antigravity 的 **MCP Servers** 设置中刷新 `agy-market_agy-market`。

## 3. 安全与合规要求

* 禁止自动静默执行任何第三方安装脚本；
* 严禁写入或破坏宿主 `~/.gemini/config/config.json`；
* 涉及客户端资源修改（汉化、主题、CDP 注入等）的插件必须标注 `type: "patch"` 与 `riskHint: "high"`。
