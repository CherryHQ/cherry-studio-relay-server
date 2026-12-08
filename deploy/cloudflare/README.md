# Cloudflare Workers + Durable Objects

这是托管 Relay runtime，可独立部署，不需要 Bun 服务器、Docker、Tunnel 或 Cherry 账号服务。
本地工具使用 Bun 1.4.4；Wrangler/Miniflare 使用 Node.js 24，线上执行环境是 Cloudflare workerd。
和 [Cloudflare Tunnel](../cloudflare-tunnel/README.md) 是两种部署方式。

## 一键部署

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

登录 Cloudflare 并关联 GitHub，按页面提示创建自己的仓库和 Worker，然后部署。
Cloudflare 会根据仓库根目录的 [`wrangler.jsonc`](../../wrangler.jsonc) 创建并绑定 Durable Object；
构建命令使用 `bun run build`，部署命令使用 `bun run deploy`，根目录保持 `/`。
部署完成后，将 `https://<Worker 名称>.<账户子域>.workers.dev` 填入桌面的「自建 Relay → Relay 服务地址」，然后[连接并扫码配对](../../docs/open-source-deployment.zh-CN.md#3-连接桌面和手机)。

按钮导入整个仓库，以包含 Worker 依赖的共享包；不要只导入 `deploy/cloudflare/` 子目录。
自动部署流程见 [Cloudflare 官方说明](https://developers.cloudflare.com/workers/platform/deploy-buttons/)。

## 启动与部署

在仓库根目录执行：

```sh
bun install --frozen-lockfile
bun run dev:cloudflare
```

在另一个终端验证本地入口：

```sh
bun run smoke:relay ws://localhost:8787/v1/relay
```

`bun run build:cloudflare` 只为自建和官方两种配置生成 dry-run 产物，不创建线上资源。
使用自己的 Cloudflare 账号部署前，修改根目录 [`wrangler.jsonc`](../../wrangler.jsonc) 顶层的 `name`，然后：

```sh
bun x wrangler login
bun run deploy
bun run smoke:relay wss://YOUR-WORKER.YOUR-SUBDOMAIN.workers.dev/v1/relay
```

生产客户端保存该 HTTPS origin，通过 `/v1/relay` 使用 WSS；无需更换 QR 结构。
可以按 Cloudflare 官方流程绑定自定义域名。`/healthz` 和 `/readyz` 仅检查入口，不证明会话容量充足；
容量满时 upgrade 返回 503。正式部署仍需配置账户级用量限制和入口访问策略，资源限制只作用于当前 DO。

## GitHub 自动部署

本仓库的 `main` 分支已通过 Cloudflare Workers Builds 连接到 `cherry-relay`。
推送提交或合并 PR 后，验证成功才发布到
<https://cherry-relay.cherryai.workers.dev>；其他分支和 PR 不启用预览构建。

- 根目录：`/`；Node.js 24；Bun 版本读取根目录 `package.json` 的 `packageManager`。
- 构建命令：`bun run verify && bun run build:cloudflare && bun run check:cloudflare`。
- 部署命令：`bun run deploy:cloudflare`，即 `wrangler deploy --env official`，使用官方入口
  `src/cloudflare/official.ts`；访问许可为必需项，见下文。
- 构建变量：`NODE_VERSION=24`、`WRANGLER_SEND_METRICS=false`。
- 部署凭证：Cloudflare 中的 `cherry-relay build token`，无需向 GitHub 仓库添加密钥。

在 Worker 的“设置 → 构建”中维护这些配置，在“部署”中查看每次提交的构建日志和发布结果。
自建或 fork 仓库需要在自己的 Cloudflare 账号中单独建立 Git 连接，部署命令使用 `bun run deploy`；
`deploy:cloudflare` 部署的是官方入口，未配置许可时会拒绝所有连接。

## 会话与休眠

当前一个部署对应一个固定名称 `relay-v1` 的 DO，可承载多个桌面、用户和会话。
现有协议在 WebSocket 建立后才发送 target，因此这一版不按 target 分片，不声称无限横向扩展。
更改 DO 名称或 namespace 会使原连接与新连接失去共同 owner，升级时应让客户端重新会合。

采用 `acceptWebSocket` 和平台 WebSocket 事件处理器。角色、ownerEpoch、等待期限、已消费票据、
DATA/ACK 计数及边界、速率桶和发送回执预算保存在 socket attachment 中。
App socket 是该会话快照的唯一持有者，桌面数据 socket 只保存 session 引用；密文不写入 attachment。
唤醒后恢复同一组 socket，不重复发送 ready、不重放 DATA，也不重新开放票据。
不兼容快照或缺失角色会关闭受影响连接，端点重新握手，已有配对不变。

没有常驻 `setInterval`。握手、waiting、未 ACK 数据和收包回执的超时使用 DO alarm；
只在需要更早期限时设置 alarm。ACK 不逐帧写数据库，空闲时至多执行一次已排定的清理 alarm，
之后不周期唤醒。平台协议级 ping/pong 不唤醒 DO；不增加业务层定时心跳。
代码更新、平台故障和真正断线仍可能中断连接，端点必须保留重连与业务恢复能力。

`new_sqlite_classes` 是 Cloudflare 的 DO 类型声明。本实现只调用 alarm API，
不建立账号、设备或消息表，也不使用 KV/SQL 保存会话；socket 附属状态随连接结束失效。

## 背压与客户端要求

Cloudflare WebSocket 没有可用的 `bufferedAmount`/`drain`，普通 DATA ACK 的序号可预测，
不能用它证明原生发送队列已经排空。

本适配器发送 `{v:1,type:"probe",nonce}`，客户端收到后原样回送
`{v:1,type:"probe_ack",nonce}`。128-bit 随机值位于之前输出之后；匹配回执证明接收端读取了
之前的 FIFO 输出，才释放对应的发送预算。这不返还 DATA 窗口，不进入 Noise 或业务流。
每个 socket 最多一个待确认 probe；按字节/消息数量触发，不按时间周期发送。
超出预算直接结束会话，直到平台 close/error 回调才释放预留容量。

使用本次更新后的 `relay-protocol`、`relay-client`。connect/attach/RelayStream 自动处理 probe。
桌面在线监听器必须在解析会合消息前调用：

```ts
import { respondToRelayProbe } from '@cherrystudio/relay-client'

if (respondToRelayProbe(socket, messageText)) return
const control = parseServerControl(messageText)
```

旧客户端不能直接切到这个入口：首次连接即发送 probe，以便尽早暴露不兼容。
Bun runtime 继续使用原生背压，不发送 probe；新客户端仍能连接 Bun。
协议外层二进制帧与原有 Noise、身份、配对协议保持兼容。

## 资源设置

默认每个 DO：128 个 socket、32 个 target、32 个 session、每 target 8 个 session；
每方向 64 KiB DATA、256 KiB window、64 个在途帧。
输出预算为每 socket 1 MiB、整个 DO 16 MiB，包含尚未被随机回执证实读取的输出。
在途帧数量上限保证双向快照低于平台 16 KiB attachment 限制。

可以在 Wrangler `vars` 中设置 JSON 字符串 `RELAY_CONFIG`，例如：

```json
{
  "vars": {
    "RELAY_CONFIG": "{\"maxConnections\":64,\"maxSessions\":16,\"maxSessionsPerTarget\":4}"
  }
}
```

配置校验禁止突破上述 socket/session/快照/总输出预算上限。
`closeGraceMs`/`drainMs` 是 Bun 生命周期参数，DO 不靠它们实现 terminate 或 SIGTERM 排空。
Workers 原生接收消息上限由平台控制，应用在回调中拒绝超过协议上限的消息；
输出预算不代表整个 isolate RSS、平台接收队列或 TCP/TLS 内存的上限。
容量与费用需要云端实测，不能把本地 smoke 当作负载测试。

## 官方入口访问许可

`wrangler.jsonc` 有两种入口：

| 入口                                  | 部署命令                    | 访问许可                                    |
| ------------------------------------- | --------------------------- | ------------------------------------------- |
| 自建（顶层配置，`worker.ts`）         | `bun run deploy`、一键部署  | 默认不需要，保持原有连接流程                |
| 官方（`env.official`，`official.ts`） | `bun run deploy:cloudflare` | 必需：缺失或无效许可返回 401，不建立 socket |

官方入口必须设置 `RELAY_GRANT_AUDIENCE` 和 `RELAY_GRANT_PUBLIC_KEYS`。用 secret 保存，
`wrangler deploy` 不会清除它们（在控制台添加的普通变量会被下次部署覆盖）：

```sh
bun x wrangler secret put RELAY_GRANT_AUDIENCE --env official
bun x wrangler secret put RELAY_GRANT_PUBLIC_KEYS --env official
```

任一缺失、为空或格式错误时部署仍会成功，但每次 upgrade 都返回 503 并记录 `grant_policy_invalid`，
不会退化为开放接入。Worker 在转发给 DO 之前验证 `Sec-WebSocket-Protocol` 中的许可，
格式与客户端要求见 [runtime 文档](../../docs/runtime.md#3-官方入口的访问许可)。
自建入口也可以同时设置这两个变量以要求许可；两者都为空视同未设置，只设一个则同样返回 503。
Worker 不按 isolate 限制 upgrade 速率，伪造许可的验证消耗 Worker CPU，需要时在 Cloudflare 配置速率限制规则。

## 验证

配对后掉线、反复重连、休眠恢复异常的日志采集与判断步骤见
[Relay 连接排查](../../docs/relay-debugging.md)。Worker 输出 `RelayDO` 结构化生命周期日志，
不记录密钥、票据或转发帧，也不为日志增加定时器和逐帧存储。

```sh
bun run verify
bun run build:cloudflare
bun run check:cloudflare
```

最后一项启动隔离的本地 workerd，在保留 socket 的情况下强制清空 DO 内存，
校验 constructor 确实重跑、ownerEpoch 保留、票据不可重放、序号/ACK 继续有效，
以及已经建立的 Noise 通道可继续上传 1 MiB 密文并接收反向响应。测试入口不进入部署产物。
需要 Node.js 24，测试结束关闭所有临时进程。CherryAI 账号已完成部署，公网 smoke 通过健康检查、
会话会合、双向各 1 MiB DATA/ACK 和关闭流程；云端休眠计费和长期压测仍未验证。

官方依据：[休眠与 attachment](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)、
[生命周期与定时器](https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/)、
[WebSocket API](https://developers.cloudflare.com/workers/runtime-apis/websockets/)、
[计费](https://developers.cloudflare.com/durable-objects/platform/pricing/)。
