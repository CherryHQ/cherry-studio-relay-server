# npm 包发布

沿用 [Cherry Studio 的 Changesets 流程](https://github.com/CherryHQ/cherry-studio/blob/main/.github/workflows/release-packages.yml)，发布 `@cherrystudio/relay-protocol` 和
`@cherrystudio/relay-client`。根工程保持 private，runtime 的容器发布仍由 `Container` 流水线负责。

## 日常流程

1. 修改公共包后运行 `bun run changeset`，选择需要发布的包、版本级别并填写用户可见的变更。
   runtime 或部署配置的独立修改不需要包版本变更。
2. 将生成的 `.changeset/*.md` 与代码一起提交，运行 `bun run verify`。
3. 合入 `main` 后，`Release Packages` 验证本次提交，自动创建或更新
   `changeset-release/main` 分支上的 `chore: version packages` PR。
4. 检查版本、内部依赖、`CHANGELOG.md` 和 `bun.lock`，合并版本 PR。
   流水线重新验证后用 Changesets 发布 npm 上尚不存在的版本，并在 Actions summary 中列出结果。

工作流只在 `CherryHQ/cherry-studio-relay-server` 的 `main` 上发布，串行执行且跳过已被新提交替代的运行。
可以在 Actions 中选择 `Release Packages`，以 `main` 手动重跑。
与 Cherry Studio 一致，不创建 GitHub Release，也不推送包版本 tag。

## 首次接入

- GitHub Actions 需要允许创建 PR（Settings → Actions → General → Allow GitHub Actions to
  create and approve pull requests），工作流已声明 contents / pull-requests 写权限。
- 在仓库 secrets 配置 `NPM_TOKEN`，或开放同名组织 secret 给此仓库。它必须能在
  `@cherrystudio` scope 下创建和发布这两个包；无人值守发布需使用允许 bypass 2FA 的 granular token。
  不要把 token 写入源码或 `.npmrc`。
- 两个包的首个公开版本均为 `0.1.0`。版本记录见 [relay-client](../packages/relay-client/CHANGELOG.md) 和 [relay-protocol](../packages/relay-protocol/CHANGELOG.md)。

包已存在后也可以为两个包分别配置 npm Trusted Publisher：组织 `CherryHQ`、仓库
`cherry-studio-relay-server`、工作流文件名 `release-packages.yml`，允许直接 `npm publish`。
工作流已提供 `id-token: write`；配好后可移除 `NPM_TOKEN`，由 npm 使用 OIDC 发布。
配置步骤见 [npm 官方文档](https://docs.npmjs.com/trusted-publishers/)。

## Bun 与 npm 的分工

Bun 负责安装、构建和验证；Changesets 在此工作区中调用 npm 发布。
`relay-client` 对 `relay-protocol` 使用精确版本，Bun 仍将匹配版本解析为本地 workspace，
Changesets 会在协议包升级时同步更新客户端依赖和版本。
不要把这个公共依赖改成 `workspace:*`：npm 发布不会替它转换版本，消费者会无法安装。
根工程的 private 开发依赖可以继续使用 `workspace:*`。

`bun run changeset:version` 生成版本和 changelog 后，会刷新 `bun.lock` 并按仓库规范格式化。
通常由版本 PR 自动执行；需要本地检查时，可在临时工作副本中运行：

```sh
bun run changeset:status
bun run changeset:version
bun install --frozen-lockfile
bun run verify
```

`check:packages` 使用与发布一致的 `npm pack` 产物，检查公开配置、依赖版本、文件清单，
再验证离线安装、DOM 类型消费者、模块导入和浏览器 bundle。
本地验证不会发布 npm 包；实际发布和凭据验证以 Actions 运行结果为准。
