# Changesets

Relay 公共包的版本和 changelog 由 Changesets 管理，与 Cherry Studio 的包发布流程一致。

修改公共包后运行 `bun run changeset`，提交生成的变更记录。
合入 `main` 后流水线创建或更新版本 PR；版本 PR 合并后自动发布 npm 包。

发布配置、首次发布和本地检查见[包发布说明](../docs/package-releases.md)。
