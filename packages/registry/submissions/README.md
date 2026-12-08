# 投稿 AGY Market 扩展

每个扩展提交一个 JSON 文件，通过 GitHub PR 合入。用 `owner__repo.json` 命名。在同一个仓库投稿多个扩展时，在文件名加子包名，例如 `owner__repo__tool.json`。

```json
{
  "url": "https://github.com/owner/repo",
  "branch": "main",
  "subdir": "packages/tool",
  "displayName": { "zh-CN": "工具名称", "en": "Tool Name" },
  "summary": { "zh-CN": "说明插件能完成什么工作。", "en": "Describe what the extension does." },
  "domain": "development",
  "functionDescription": { "zh-CN": "主要功能、适用场景和使用方法。", "en": "Features, use cases and usage." },
  "compatibilityRequirement": { "zh-CN": "需要 Node.js 20；API Key 由用户配置。", "en": "Node.js 20; user-provided API key." },
  "screenshots": ["https://raw.githubusercontent.com/owner/repo/main/docs/screenshot.png"]
}
```

仓库地址和至少一种语言的简介必填。根包可省略 `subdir`，省略 `branch` 时使用 GitHub 默认分支。功能分类可省略，市场会按扩展信息归类。

功能介绍、兼容要求和截图均可省略。兼容要求是作者声明，页面会与自动核验依据分开显示。截图最多 3 张，使用本仓库 raw 图片或 GitHub 附件的 HTTPS 地址；不接受 SVG、脚本或本机地址。核验通过后会从固定提交的 README 提取纯文本和安全预览图，不执行 README 的 HTML 或第三方脚本。

PR 检查固定提交、校验包文件，调用 AGY Market 安装器在临时配置中试装。核验过程不会执行第三方插件、钩子或构建脚本。需要人工确认风险、扫描覆盖范围、构建脚本或转换缺口时，检查会报告原因。

通用清单通过结构、入口文件和宿主支持能力判断，不要求介绍中包含 Antigravity 关键词。证据不足或包含不支持的功能时进入待人工复核，不能因目录可识别就声称兼容。通过核验只表示固定提交可通过静态检查并隔离落盘，不代表已在宿主中运行。

合入 `main` 后目录 CI 会重新核验并发布至 `catalog-latest`。定时任务也会从 Antigravity 的 GitHub 标签和 DSH 目录挑选候选。可在 AGY Market 的「社区目录核验」查看最近一批核验结果，也可从 [目录发布页](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest) 下载 `catalog-verification.json` 查看各候选的结果和原因。
