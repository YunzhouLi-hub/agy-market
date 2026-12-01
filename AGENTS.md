# AGY Market 目录维护

公开目录通过 `.github/workflows/sync-catalog.yml` 独立发布到 `catalog-latest`。正式插件版本走 `.github/workflows/release.yml`。目录发布的验证任务使用只读权限，发布任务只上传验证后的产物。

社区投稿位于 `packages/registry/submissions/`。自动发现候选和投稿共用 `packages/registry/scripts/catalog-intake.mjs`。新增条目须经过固定提交的安装器校验和隔离落盘。第三方插件、钩子及构建脚本不在核验期间运行。核验结果和失败原因记录到 `catalog-verification.json`。

现有内置目录是历史基线。新扩展通过投稿或自动发现进入目录，使用 `verifiedInstall` 记录核验提交。修改归档验证或安装路径时，同步检查目录核验与客户端的提交哈希约束。
