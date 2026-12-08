# Cherry Relay

[English](README.md) | **简体中文**

Cherry Relay 让手机上的 Cherry Studio 跨网络连接桌面端。连接采用端到端加密，电脑无需开放公网端口。

## 用手机连接电脑

1. 在电脑上打开「设置 → 设备互联」。使用官方服务时，选择「Cherry Relay」，登录有 Relay 权益的账号；使用自建服务时，选择「自定义 → 自建 Relay」，填入 HTTPS 地址并保存。点「连接」。
2. 在电脑上点「配对手机」（首次引导中为「前往扫码」）。在手机上打开「设备互联 → 扫描二维码」，扫描电脑上的配对码。使用官方服务时，手机也需登录同一区域、有 Relay 权益的账号。
3. 核对两端的验证码，在电脑上选择授予手机的权限，点「允许」。

## 自建 Relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

可部署到 [Cloudflare Workers](deploy/cloudflare/README.md)，或使用 [Docker + Caddy](deploy/docker/README.md)、[Docker + Cloudflare Tunnel](deploy/cloudflare-tunnel/README.md)。部署后，在桌面端填写 HTTPS 地址，例如 `https://relay.example.com`。[部署步骤与常见问题](docs/open-source-deployment.zh-CN.md)
