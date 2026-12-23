const descriptions = new Map(Object.entries({
  'withastro/astro': '为 Astro 项目提供编辑器语言支持，辅助编写 .astro 组件。',
  'kilo-org/kilocode': '用自然语言描述需求，让 AI 在编辑器中生成和修改代码。',
  'roocodeinc/roo-code': '在编辑器中使用不同角色的 AI 助手，规划任务、编写代码和调试。',
  'rust-lang/rust-analyzer': '为 Rust 提供代码补全、类型提示、定义跳转和错误诊断。',
  'graphql/graphiql': '编写 GraphQL 查询时自动补全字段、校验语法并跳转到定义。',
  'vscodevim/vim': '在 VS Code 中使用 Vim 的编辑模式、快捷键和移动命令。',
  'james-yu/latex-workshop': '编写、编译和预览 LaTeX 文档。本地编译需要安装 TeX 发行版。',
  'moonshotai/kimi-code': '在 VS Code 中使用 Kimi Code 辅助阅读和编写代码。',
  'pyrefly-org/pyrefly': '为 Python 提供类型检查、代码补全和定义跳转。',
  'prettier/prettier-vscode': '使用 Prettier 按项目配置统一代码的缩进、换行和引号格式。',
  'luals/lua-language-server': '为 Lua 代码提供自动补全、诊断和定义跳转。',
  'golang/vscode-go': '在 VS Code 中编写、测试和调试 Go 程序。开发时需要 Go 工具链。',
  'thunderclient/thunder-client-support': '在编辑器中发送 REST API 请求，查看响应并测试接口。',
  'tailwindlabs/tailwindcss-intellisense': '为 Tailwind CSS 提供类名补全、样式预览和错误提示。',
  'yzhang-gh/vscode-markdown': '使用快捷键编写 Markdown，生成目录并预览排版。',
  'dotnet/vscode-csharp': '为 C# 项目提供代码补全、导航和诊断。',
  'cweijan/vscode-database-client': '连接 MySQL、PostgreSQL、Redis 等数据库，浏览数据并执行查询。',
  'microsoft/vscode-pull-request-github': '在编辑器中查看 GitHub 议题、审查拉取请求并参与讨论。',
  'tamasfe/taplo': '为 TOML 配置文件提供格式化、自动补全和校验。',
  'redhat-developer/vscode-java': '为 Java 项目提供代码补全、格式化、重构和 Maven、Gradle 支持。',
  'shopify/ruby-lsp': '连接 Ruby 语言服务器，在编辑器中导航和检查 Ruby 代码。',
  'microsoft/vscode-eslint': '使用 ESLint 检查代码并按项目规则修复可自动处理的问题。',
  'vscode-icons/vscode-icons': '为文件和文件夹添加分类图标，方便在项目树中识别文件类型。',
  'microsoft/vscode-cpptools': '为 VS Code 的 C/C++ 扩展提供界面主题。',
  'material-extensions/vscode-material-icon-theme': '用 Material Design 图标区分项目中的文件类型和文件夹。',
  'binaryify/onedark-pro': '在 VS Code 中使用源自 Atom 的 One Dark 深色配色。',
  'catppuccin/vscode-icons': '用 Catppuccin 的柔和配色显示文件和文件夹图标。',
  'dracula/visual-studio-code': '为 VS Code 界面和代码高亮应用 Dracula 深色主题。',
  'illixion/vscode-vibrancy-continued': '为 VS Code 窗口添加半透明和背景模糊效果。',
  'beardedbear/bearded-theme': '提供多套 Bearded 编辑器配色，用于切换界面和语法高亮风格。',
  'ayu-theme/vscode-ayu': '提供 Ayu 亮色、深色和 Mirage 三套编辑器配色。',
  'rose-pine/vscode': '将 Rosé Pine 的柔和色调应用于编辑器界面和语法高亮。',
  'thang-nm/flow-icons': '为 VS Code 的项目文件树提供 Flow 图标包。',
  'jdinhify/vscode-theme-gruvbox': '使用 Gruvbox 暖色调区分代码中的关键字、字符串和注释。',
  'akamud/vscode-theme-onedark': '将 Atom 的 One Dark 配色移植到 VS Code。',
  'emmanuelbeziat/vscode-great-icons': '提供两百多种文件图标，在项目树中区分不同类型的文件。',
  'misolori/vscode-fluent-icons': '用 Fluent 风格图标替换 VS Code 界面中的功能图标。',
  'eclipse-theia/vscode-builtin-extensions': '使用 Seti UI 文件图标区分项目中的文件类型。',
  'material-extensions/vscode-material-product-icons': '为 VS Code 的工具栏和界面控件提供 Material 风格图标。',
  'bastndev/lynx-theme-pro': '为多种编辑器提供八套界面主题和三套图标包。',
  'gitpod-io/gitpod-vscode-theme': '在 VS Code 中使用 Gitpod 风格的编辑器配色。',
  'timdeen/dracula-2': '以紫色和粉色为主的深色主题，提供语义高亮。',
  'robb0wen/synthwave-vscode': '使用复古霓虹色彩突出代码和界面元素。',
  'daltonmenezes/aura-theme': '为 VS Code 提供 Aura 深色界面和语法高亮。',
  'sdras/night-owl-vscode-theme': '提供适合夜间使用的深色主题和对应的浅色版本。',
  'anthropics/skills/skills/frontend-design': '为网站和应用设计前端页面，编写布局、组件和样式。',
  'anthropics/skills/skills/internal-comms': '起草团队周报、项目进展和内部通知。',
  'anthropics/skills/skills/pdf': '提取 PDF 文本和表格，合并、拆分或新建 PDF 文件。',
  'anthropics/skills/skills/pptx': '创建和编辑 PowerPoint 演示文稿，调整幻灯片内容及版式。',
  'anthropics/skills/skills/theme-factory': '为幻灯片、文档和网页统一字体与配色。',
  'anthropics/skills/skills/canvas-design': '设计海报和静态图形，输出 PNG 或 PDF 文件。',
  'anthropics/skills/skills/claude-api': '使用 Claude API 或 Anthropic SDK 开发应用。',
  'anthropics/skills/skills/doc-coauthoring': '分步骤协作撰写文档，整理背景材料、修订章节并检查可读性。',
  'anthropics/skills/skills/docx': '编写和排版 Word 文档，处理段落、标题与表格。',
  'anthropics/skills/skills/brand-guidelines': '为文档和设计应用 Anthropic 的品牌配色与字体规范。',
  'anthropics/skills/skills/algorithmic-art': '通过编程生成图形艺术作品，调整参数和随机种子。',
  'anthropics/skills/skills/mcp-builder': '构建 MCP 服务，让 AI 助手通过工具调用外部接口。',
  'anthropics/skills/skills/skill-creator': '创建、改进和评估技能，检查技能的触发条件和输出。',
  'anthropics/skills/skills/slack-gif-creator': '制作适合在 Slack 中使用的 GIF 动画。',
  'anthropics/skills/skills/web-artifacts-builder': '使用前端组件构建可交互的网页作品。',
  'anthropics/skills/skills/webapp-testing': '使用 Playwright 操作本地网页，检查交互并保存截图。',
  'anthropics/skills/skills/xlsx': '读取和编辑电子表格，整理数据、设置公式并生成图表。',
  'obra/superpowers': '用技能组织软件开发流程，涵盖需求讨论、计划、测试和代码审查。',
  'n8n-io/n8n': '通过可视化工作流连接应用和 API，例如定时汇总表格数据并发送通知。',
  'f/prompts.chat': '浏览和整理社区提供的提示词，按任务查找可复用的示例。',
  'anthropics/skills': 'Anthropic 技能集合，涵盖文档处理、网页设计和开发工具。',
  'anthropics/claude-code': '在终端中用自然语言处理编程任务，例如让 Claude 解释当前项目的目录结构。',
  'anomalyco/opencode': '在终端中使用开源编程助手阅读、修改和调试项目代码。'
}));

const previews = new Map(Object.entries({
  'primer/github-vscode-theme': 'https://user-images.githubusercontent.com/378023/132220037-3cd3e777-55a6-445f-9a2e-da6020ebd78d.png',
  'rose-pine/vscode': 'https://user-images.githubusercontent.com/47515065/167261776-6ba49a1a-3f02-4e27-8636-797b90c9f8ec.png',
  'gitpod-io/gitpod-vscode-theme': 'https://user-images.githubusercontent.com/22498066/135150975-23bba3a6-f099-48c5-83ed-a1a6627ff0e9.png',
  'catppuccin/vscode-icons': 'main/assets/catwalk.webp',
  'beardedbear/bearded-theme': 'master/assets/themes.png',
  'jdinhify/vscode-theme-gruvbox': 'main/images/screenshots.jpg',
  'akamud/vscode-theme-onedark': 'master/screenshots/preview.png',
  'emmanuelbeziat/vscode-great-icons': 'main/images/preview.png',
  'sdras/night-owl-vscode-theme': 'main/first-screen.jpg',
  'doki-theme/doki-theme-vscode': 'main/screenshots/chuunibyou/rikka_dark_code.png',
  'google-deepmind/robotics-antigravity-plugin': 'main/plugins/overview.png',
  'lumidarin/agy-capsule': 'main/assets/readme/hero.gif',
  'aklkbqx/agy-swap': 'main/docs/assets/switch.gif',
  'james-yu/latex-workshop': 'master/demo_media/build.gif',
  'thunderclient/thunder-client-support': 'refs/heads/main/images/thunder-client-v2.png',
  'yzhang-gh/vscode-markdown': 'master/images/gifs/toggle-bold.gif',
  'microsoft/vscode-eslint': 'main/images/2_1_10/eslint-dialog.png'
}));

function contentKey({ repo }) {
  const path = (repo?.owner + '/' + repo?.name).toLowerCase();
  if (repo?.url?.toLowerCase() !== 'https://github.com/' + path) return '';
  return repo.subdir ? path + '/' + repo.subdir : path;
}

export function catalogDescription(item) {
  if (item.functionDescription) return item.functionDescription;
  const summary = item.summary?.['zh-CN']?.replace(/^【[^】]*】\s*/, '');
  if (/\p{Script=Han}/u.test(summary || '')) return undefined;
  const description = descriptions.get(contentKey(item));
  if (description) return { 'zh-CN': description, en: item.summary?.en || summary };
}

export function catalogPreview(item) {
  if (item.verifiedInstall || item.screenshots?.length || item.readmePreview?.screenshots?.length) return [];
  const preview = previews.get(contentKey(item));
  if (!preview) return [];
  if (preview.startsWith('https://')) return [preview];
  return ['https://raw.githubusercontent.com/' + item.repo.owner + '/' + item.repo.name + '/' + preview];
}
