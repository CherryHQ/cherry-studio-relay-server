# 自建 Cherry Relay

[English](open-source-deployment.md) | **简体中文**

部署完成后，你会得到一个手机和电脑都能访问的 HTTPS 地址。只需在桌面端设置一次，手机通过配对二维码取得连接信息。默认自建模式无需 Cherry 账号、套餐或数据库。

## 1. 选择部署方式

| 方式 | 准备条件 | 操作 |
| --- | --- | --- |
| Cloudflare Workers + Durable Objects | Cloudflare 账号，使用部署按钮时还需关联 GitHub | [一键部署](../deploy/cloudflare/README.md#一键部署)。部署后可直接使用 Worker 的 HTTPS 地址。 |
| Docker + Caddy | 可运行 Docker Compose 的服务器、指向该服务器的域名、入站 TCP 80 和 443 | [启动 Caddy 和 Relay](../deploy/docker/README.md)。已有 HTTPS 反向代理时可选同一指南中的本机端口配置。 |
| Docker + Cloudflare Tunnel | 可运行 Docker 的机器、可配置的 Cloudflare 域名、出站网络 | [创建命名 Tunnel 并启动容器](../deploy/cloudflare-tunnel/README.md)。主机可以位于 NAT 后。 |

自建 Worker 使用部署说明中的默认环境。自管代理需要支持 WebSocket 升级，并把同一会话的连接转发到同一个 Relay 实例。[运行配置与限制](runtime.md)

## 2. 检查服务

以下命令以 `relay.example.com` 为例，请替换为自己的域名。

```sh
curl --fail https://relay.example.com/readyz
```

HTTP 200 表示入口就绪。如果要确认代理能转发 WebSocket，在已安装依赖并执行过 `bun run build` 的仓库根目录运行：

```sh
bun run smoke:relay wss://relay.example.com/v1/relay
```

这个命令会让两个测试端通过默认自建服务会合，并双向传输数据。设备配对还需执行下一步。

## 3. 连接桌面和手机

1. 桌面打开「设置 → 设备互联」，在「连接方式」选择「自定义」，再选「自建 Relay」。
2. 在「Relay 服务地址」填入 `https://relay.example.com`，只填协议、域名和可选端口。点「保存」，再点「连接」。
3. 等状态变为「已通过 Relay 连接」，点「配对手机」或「前往扫码」。手机打开「设备互联 → 扫描二维码」。核对验证码后，在桌面选择权限并点「允许」。
4. 要确认跨网可用，可以让手机切到移动数据，再打开已配对的电脑，访问一项已授权的功能。配对关系保存在设备上。

## 常见问题

| 遇到的情况 | 可以怎么做 |
| --- | --- |
| 桌面提示服务地址无效 | 填 `https://relay.example.com`。去掉 `/v1/relay`、查询参数和凭据，`wss://` 地址用于命令行检查。 |
| 已保存地址，仍显示「尚未连接」 | 点「连接」启动桌面的 Relay 监听，等状态更新后再显示二维码。 |
| 健康检查成功，桌面仍显示「Relay 不可用」 | 从外部网络运行上面的 WebSocket 检查。使用反向代理时，确认域名证书有效，且 `/v1/relay` 支持 WebSocket 升级。 |
| 手机提示配对邀请已过期 | 在电脑上刷新二维码，重新扫描，然后核对两端验证码。 |

更多诊断步骤见[连接排查](relay-debugging.md)。部署测试与容量测量的范围见[部署记录](deployment-status.md)。
