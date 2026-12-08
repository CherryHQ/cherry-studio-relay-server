# Cherry Relay

**English** | [简体中文](README.zh-CN.md)

Cherry Relay connects the Cherry Studio mobile app to your desktop across networks. Traffic is encrypted end to end, and your desktop needs no public port.

## Connect your phone to your desktop

1. On the desktop, open **Settings → Device Connections**. Choose **Cherry Relay** and sign in with Relay access, or choose **Custom → Self-hosted Relay**, enter your HTTPS address, and select **Save**. Select **Connect**.
2. Select **Pair a phone** (or **Continue to scan** during setup). On the phone, open **Device Connections → Scan QR code** and scan the code on your desktop. For the hosted service, sign in with Relay access in the same region.
3. Match the verification codes on both devices, choose the phone’s permissions, and select **Approve** on the desktop.

## Self-host Cherry Relay

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

Use [Cloudflare Workers](docs/open-source-deployment.md#cloudflare-workers), [Docker with Caddy](docs/open-source-deployment.md#docker-with-caddy), or [Docker with Cloudflare Tunnel](docs/open-source-deployment.md#docker-with-cloudflare-tunnel). Enter the resulting HTTPS address in the desktop app, for example `https://relay.example.com`. [Setup and troubleshooting](docs/open-source-deployment.md)
