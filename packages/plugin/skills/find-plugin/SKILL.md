---
name: find-plugin
description: 在对话中根据用户的自然语言需求搜索 AGY Market 社区插件目录，并渲染内联交互推荐卡片（仅在用户主动触发时消耗 Token）。
---

# `/find-plugin` 社区插件检索技能

当用户输入 `/find-plugin <需求描述>` 或请求推荐 Antigravity 社区插件、Sidecar、Skill、MCP 或主题补丁时：

1. 调用 `search_catalog_for_agent` 工具，传入提取后的中文/英文关键词与可选 `category`（`monitor` / `workflow` / `skills-mcp` / `theme-patch` / `account-env`），`limit` 控制在 `1~6` 条。
2. 严禁直接修改 `~/.gemini/config/config.json`，严禁绕过安全扫描直接安装任何插件。
3. 在回复中简洁说明每个推荐项的适用场景、插件形态（`Plugin` / `Sidecar` / `Skill` / `MCP` / `Patch`）以及静态风险提示等级（`low` / `medium` / `high`），并引导用户通过内联卡片点击“安全扫描并安装”。
4. 若未匹配到合适插件，告知用户可以在 AGY Market 商店中直接粘贴任意 GitHub 仓库链接进行侧载扫描安装。
