# 可选外部接入授权

默认 Relay 不要求产品账号，也不限制谁可以使用中转。需要限制使用者时，Bun 和 Workers/DO 均可启用外部授权。
同一份公开代码通过运行时配置对接独立服务，无需 fork；账号、凭证签发、成员与套餐规则留在产品后端。

## 上线顺序和职责

先上线授权接口，再更新客户端取票，最后启用 Relay 生产鉴权。本仓库提供通用校验接口和客户端传参能力，
不提供产品的取票接口，也不会自动开启生产鉴权。开放模式继续支持旧客户端；外部授权模式拒绝无凭证连接。

产品后端验证使用资格，签发限定 Relay audience、操作、目标和期限的专用凭证。客户端只把它交给已信任的 Relay origin，
不向 Relay 发送产品 access/refresh token。Relay 调用授权服务取得有限期许可，随后在本地执行连接限制，DATA/ACK 不触发远程授权。
服务间 secret 用于证明请求来自受信 Relay，不代替客户端的使用许可。

## 配置

| 配置 | 含义 |
| --- | --- |
| `RELAY_AUTH_MODE` | 默认未设置或 `open`；启用时为 `external`，其他值报错。 |
| `RELAY_AUTH_URL` | 必填 HTTPS 授权地址，禁止用户信息、query、fragment 和重定向。 |
| `RELAY_AUTH_AUDIENCE` | 必填部署标识，例如 `company-relay-production`。 |
| `RELAY_AUTH_SERVICE_TOKEN` | 必填服务间 secret，32–2048 个非空白 ASCII 字符，建议安全随机生成。 |
| `RELAY_AUTH_POLICY_VERSION` | 默认 `1`，更改后 DO 恢复时拒绝旧策略连接。 |
| `RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT` | 每实例每主体连接上限，默认 `16`，范围 `1–512`。 |

开放模式存在其他上述配置时也会报错，避免部分配置导致静默开放。外部授权配置不完整时拒绝初始化。
端点、audience、策略版本与连接限额共同标识策略；服务间 secret 轮换本身不撤销已有许可。

Cloudflare 非敏感配置放在部署使用的 Wrangler `vars`；secret 在 Worker 的 **Settings → Variables and Secrets** 配置，
也可用 `bun x wrangler secret put RELAY_AUTH_SERVICE_TOKEN`。该命令会发布新版本，须在配套服务和客户端就绪后执行。
**Build secrets 不自动成为运行时 secret。** 原仓库自动构建可保留，构建不需要内部仓库权限，也不应把 secret 内联进产物。
本地用被 Git 忽略的 `.dev.vars`。Bun 使用同名环境变量；Docker 已支持被忽略的 `deploy/docker/runtime.env`。
生产凭据由部署环境注入，不提交到仓库。参见 [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/) 和
[构建配置](https://developers.cloudflare.com/workers/ci-cd/builds/configuration/)。

## 客户端

首条 `listen`、`connect`、`attach` 消息支持 `credential`，最多 2048 个非空白 ASCII 字符，消息总上限仍为 4096 字节。
其他控制消息和二进制帧不带凭证。凭证不进入 URL，不依赖浏览器无法自定义的 WebSocket header。

```json
{ "v": 1, "type": "connect", "targetId": "<64 lowercase hex>", "credential": "<relay-only credential>" }
```

`connectRelayStream()` / `attachRelayStream()` 支持 `options.credential`，创建 socket 前验证并快照。
监听 owner 在 `listen` 中传入凭证。三种角色都要授权，包括已有 attach ticket 的桌面数据连接。
hostKey、ticket 和原有配对检查保持有效。等待授权时允许 transport probe 回执，其他重叠准入请求被拒绝。
未授权连接仍受原有握手超时、总连接和速率限制约束。

## HTTP 契约 v1

Relay 只请求部署配置的端点，客户端不能指定。请求时限 2 秒（含响应体），响应体最多 4096 字节。
连接关闭或握手超时会取消在途请求。

```http
POST /relay/authorize
Authorization: Bearer <RELAY_AUTH_SERVICE_TOKEN>
Content-Type: application/json

{
  "v": 1,
  "audience": "company-relay-production",
  "credential": "<relay-only credential>",
  "action": "connect",
  "targetId": "<64 lowercase hex>"
}
```

action 为 `listen`、`connect`、`attach`；attach 额外带 sessionId。listen 的 targetId 由 Relay 对 hostKey 计算，
attach 的 targetId 来自当前会话。不发送 hostKey、ticket、业务明文或客户端自报的账号/套餐。
授权服务须验证服务间凭证，以及客户端许可的期限、audience、操作、目标与当前资格。
sessionId 是附加上下文，不替代 ticket 校验。需要一次性许可时，消费与重放保护由授权服务实现。

允许时返回 HTTP 200：

```json
{ "v": 1, "allowed": true, "subject": "opaque-stable-subject", "expiresAt": 1800000000000 }
```

expiresAt 为 Unix 毫秒，必须在当前时间之后且不超过 24 小时；示例值不能直接用于生产。
subject 为稳定且不含个人信息的主体标识，1–128 字符，仅允许字母、数字和 `:._-`。
同一主体换凭证或 target 时必须保持该标识，否则会绕过主体限额。
拒绝返回 HTTP 403 或 `{ "v": 1, "allowed": false }`。超时、网络故障、重定向、非 200、无效或过大响应及过期许可
都拒绝接入，返回 WebSocket 1008 / `AUTH_DENIED`，不回退开放模式。上游异常、响应体与凭据不写入日志。

## 生命周期

许可覆盖整个 socket，包括空闲监听和 ready 会话，到期关闭。客户端重新取票和会合，不自动重放业务操作。
首版无在线续租或推送撤销：停止签发阻止新连接，已有连接最多保持到许可到期，应据此选择许可时长。
监听过期取消待会合会话；已 ready 的数据连接按各自许可结束。

主体限额计入监听、App 和桌面数据连接，关闭中的连接保留名额直到平台回收。
这是单实例连接限制，不是跨部署全局配额或累计流量计费；这些策略由外部服务协调。
原有总连接、速率、缓冲和会话上限继续生效。

DO attachment 仅保存 subject、期限和策略标识，不保存任何授权凭据。恢复不重复授权或重置期限/名额，alarm 和收包检查清理过期连接。
启用鉴权后恢复的无许可旧连接会关闭。带许可的 attachment 使用 v2，旧 runtime 不能将其当作开放连接恢复。
策略版本变更后恢复时拒绝旧许可；发布本身可能中断连接。Noise、配对批准和业务权限仍由端侧负责。

## 验证

`bun run verify` 覆盖协议、HTTP 契约、真实 Bun WebSocket 和模拟 DO 恢复的授权边界。
`bun run check:cloudflare` 在开放/授权模式运行真实 workerd，使用假授权服务验证运行时绑定、HTTP 准入、休眠后的 Noise 通道、到期及无逐帧授权。
对受保护部署 smoke 时，从安全环境注入 `RELAY_CREDENTIAL` 再执行 `bun run smoke:relay wss://.../v1/relay`。
该测试凭证需允许随机生成的目标及三种操作；不要将凭证写入命令参数或 URL。
