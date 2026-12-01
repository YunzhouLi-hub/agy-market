# 投稿 AGY Market 扩展

每个扩展提交一个 JSON 文件，通过 GitHub PR 合入。用 `owner__repo.json` 命名。在同一个仓库投稿多个扩展时，在文件名加子包名，例如 `owner__repo__tool.json`。

```json
{
  "url": "https://github.com/owner/repo",
  "branch": "main",
  "subdir": "packages/tool",
  "displayName": { "zh-CN": "工具名称", "en": "Tool Name" },
  "summary": { "zh-CN": "说明插件能完成什么工作。", "en": "Describe what the extension does." },
  "domain": "development"
}
```

仓库地址和至少一种语言的简介必填。根包可省略 `subdir`，省略 `branch` 时使用 GitHub 默认分支。功能分类可省略，市场会按扩展信息归类。

PR 检查固定提交、校验包文件，调用 AGY Market 安装器在临时配置中试装。核验过程不会执行第三方插件、钩子或构建脚本。需要人工确认风险、扫描覆盖范围、构建脚本或转换缺口时，检查会报告原因。

合入 `main` 后目录 CI 会重新核验并发布至 `catalog-latest`。定时任务也会从 Antigravity 的 GitHub 标签和 DSH 目录挑选候选。可在 AGY Market 的「社区目录核验」查看最近一批核验结果，也可从 [目录发布页](https://github.com/YunzhouLi-hub/agy-market/releases/tag/catalog-latest) 下载 `catalog-verification.json` 查看各候选的结果和原因。
