# AGY Market 目录维护

公开目录通过 `.github/workflows/sync-catalog.yml` 独立发布到 `catalog-latest`。正式插件版本走 `.github/workflows/release.yml`。目录发布的验证任务使用只读权限，发布任务只上传验证后的产物。

社区投稿位于 `packages/registry/submissions/`。自动发现候选和投稿共用 `packages/registry/scripts/catalog-intake.mjs`。新增条目须经过固定提交的安装器校验和隔离落盘。第三方插件、钩子及构建脚本不在核验期间运行。核验结果和失败原因记录到 `catalog-verification.json`。

DSH 来源按公开目录中的 GitHub 仓库和子目录轮转检查，识别原生插件、可转换清单、Skill 和 MCP 配置。检查不依赖目录介绍里的关键词。发现游标与续查状态保存在 `verified-intake.json`，发现与核验详情记录在 `catalog-verification.json`。

目录任务每 6 小时运行一次。安装核验每轮默认最多 64 个候选，同时运行最多 4 个隔离的 Worker。每个 Worker 使用独立的临时配置和安装器状态。短暂网络失败进入后续批次重试，其他结果定期复核。已核验条目的固定提交和本批统计随目录发布，页面可显示收录进度。

现有内置目录是历史基线。新扩展通过投稿或自动发现进入目录，使用 `verifiedInstall` 记录核验提交。修改归档验证或安装路径时，同步检查目录核验与客户端的提交哈希约束。

AGY Market 自更新校验安装包并暂存后，可通过 Antigravity 重启 AGY Market 的 MCP 服务完成。`server/index.mjs` 在加载 `server/runtime.mjs` 前等待已运行的安装进程完成文件替换。安装进程在替换前退出时，MCP 加载原版本，用户可在更新弹窗重试。启动日志写入标准错误，标准输出用于 MCP JSON-RPC。

Windows 更新先核验旧版的完整备份，再在现有目录内逐文件替换，并校验落盘包的摘要。只锁住插件目录时也能更新。替换失败时从备份恢复并重新核对摘要。如果安装进程中途退出且安装目录处于不完整状态，MCP 启动会报告备份路径。恢复完整备份后，MCP 会复核原版本摘要，再加载原版本并允许重试。macOS 和 Linux 使用目录重命名切换版本。

社区扩展的手动更新和批量更新共用安装事务。更新前校验已扫描的暂存包并备份旧版，在原目录逐文件替换，校验落盘后才更新安装记录。扩展根目录已有的普通 `config.json` 会保留。旧版完整备份存于扩展目录同级的 `.agy-extension-updates`，不参与扩展盘点。文件占用导致更新失败时先核验回滚，再保留体检结果供重试。如果更新中断且已装文件和记录无法核对，后续更新和卸载会报告备份路径，等待恢复后继续。阶段及失败原因写入标准错误。
