# Cherry Relay

[English](README.md) | **简体中文**

手机和电脑不在同一个 Wi-Fi 时，可以用 Cherry Relay 连接 Cherry Studio。桌面端和手机 App 都主动连到 Relay，电脑无需开放公网端口。两端使用 Noise 加密业务数据，由你在电脑上批准设备并选择权限。

## 用手机连接电脑

以下步骤对应 [Cherry Studio 桌面版 v2.2.7](https://github.com/CherryHQ/cherry-studio/releases/tag/v2.2.7) 和 [Cherry Studio App v0.7.0](https://github.com/CherryHQ/cherry-studio-app/releases/tag/v0.7.0)。

1. **在电脑上选择连接方式。** 打开「设置 → 设备互联」。首次进入时，安装手机 App 后点「已安装，去连接」。
   - **官方服务**：选择「Cherry Relay」，按提示登录有 Relay 权益的 Cherry 账号并连接。手机使用官方服务也需要登录有相应权益、与桌面 Relay 同一区域的账号。
   - **自建服务**：选择「自定义 → 自建 Relay」，输入服务地址，例如 `https://relay.example.com`，点「保存」，再点「连接」。如果还没有自己的地址，先看[自建部署指南](docs/open-source-deployment.md)。
   - **局域网或 VPN 直连**：两台设备能通过同一网络互访时，可选择「自定义 → 局域网 / VPN 直连」，按提示点「允许网络访问」，选择手机能访问的电脑地址。
2. **在手机上扫码。** 使用 Relay 时，先等电脑显示「已通过 Relay 连接」。连接方式就绪后，点「配对手机」或首次引导中的「前往扫码」。在手机 App 打开「设备互联 → 扫描二维码」，扫描电脑显示的配对码。二维码已包含连接地址。
3. **在电脑上批准。** 核对两端显示的验证码，选择允许手机使用的权限，点「允许」。手机显示已配对后，即可使用获准的功能。

下次连接时，保持桌面端运行。App 有可用直连地址时优先尝试直连，也可以通过已保存的 Relay 连接。两端支持且网络允许时，已配对的连接可自动升级为 P2P 直连。

## 自建 Relay

想使用自己的域名或服务器时，按现有环境选择一种部署方式。

| 你的环境 | 部署方式 |
| --- | --- |
| 有 Cloudflare 账号，希望免维护服务器 | [Workers + Durable Objects 一键部署](deploy/cloudflare/README.md#一键部署) |
| 有服务器和公网域名 | [Docker + Caddy 自动配置 HTTPS](deploy/docker/README.md) |
| 有可运行 Docker 的机器，希望通过出站隧道提供服务 | [Docker + Cloudflare Tunnel](deploy/cloudflare-tunnel/README.md) |

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

默认自建配置无需 Cherry 账号或数据库。部署完成后，在桌面端填写 **HTTPS 服务地址**。例如，桌面填写 `https://relay.example.com`，服务检查工具使用 `wss://relay.example.com/v1/relay`。[部署、验证与常见问题](docs/open-source-deployment.md)

## 本地开发

使用 Bun 1.4.4。完整验证还需要 Node.js 24、OpenSSL 和 tar。在仓库根目录运行：

```sh
bun install --frozen-lockfile
bun run build
bun start
```

默认监听 `127.0.0.1:8787`。保持服务运行，在另一个终端检查会合和双向传输：

```sh
bun run smoke:relay ws://127.0.0.1:8787/v1/relay
```

运行 `bun run verify` 检查构建、类型、格式、测试和打包后的依赖。维护者可参考[运行配置与协议](docs/runtime.md)、[连接排查](docs/relay-debugging.md)、[架构说明](docs/architecture.md)和 [npm 包发布流程](docs/package-releases.md)。
