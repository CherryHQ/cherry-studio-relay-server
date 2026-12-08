# Cherry Relay

**English** | [简体中文](README.zh-CN.md)

Use Cherry Relay to connect the Cherry Studio mobile app to your desktop when they’re on different networks. Both devices make outbound connections, so you can reach your desktop without opening a port on its network. The devices encrypt their traffic end to end with Noise. You approve each phone on the desktop and choose what it can access.

## Connect your phone to your desktop

These steps use the labels in [Cherry Studio Desktop v2.2.7](https://github.com/CherryHQ/cherry-studio/releases/tag/v2.2.7) and [Cherry Studio App v0.7.0](https://github.com/CherryHQ/cherry-studio-app/releases/tag/v0.7.0).

1. **Choose a connection on your desktop.** Open **Settings → Device Connections**. On first use, install the mobile app and select **Already installed? Connect your device**.

   | Connection | What to do |
   | --- | --- |
   | Cherry’s hosted service | Select **Cherry Relay** and connect. Both devices need a Cherry account with Relay access. On the phone, sign in to the same service region as the desktop Relay. |
   | Your own Relay | Select **Custom → Self-hosted Relay**, enter the HTTPS address (for example, `https://relay.example.com`), then select **Save** and **Connect**. If you need to deploy a server first, see [Self-host Cherry Relay](#self-host-cherry-relay). |
   | Direct connection over LAN or VPN | If your phone can already reach your desktop over the network, select **Custom → LAN / VPN connection**. When prompted, select **Allow network access** and choose a desktop address your phone can reach. |

2. **Scan the desktop’s QR code with your phone.** If you chose Relay, wait until the desktop shows **Connected via Relay**. Select **Pair a phone** (or **Continue to scan** during setup). On your phone, open **Device Connections → Scan QR code**. The code includes the connection address.
3. **Approve the phone on your desktop.** Check that both devices show the same verification code. Choose the permissions to grant and select **Approve**. Once pairing completes, the phone can use the features you allowed.

Leave Cherry Studio running on your desktop for future connections. The app tries available direct addresses first and can reconnect through the saved Relay. A paired session can upgrade to a direct peer-to-peer connection when both devices and the network support it.

## Self-host Cherry Relay

The default self-hosted setup requires neither a Cherry account nor a database. Choose the option that fits your environment. The linked deployment guides are in Simplified Chinese.

| Your environment | Deployment guide |
| --- | --- |
| A Cloudflare account, with no server to manage | [Cloudflare Workers + Durable Objects](deploy/cloudflare/README.md#一键部署) |
| A server with a public domain name | [Docker + Caddy with automatic HTTPS](deploy/docker/README.md) |
| A Docker host behind NAT or a firewall | [Docker + Cloudflare Tunnel](deploy/cloudflare-tunnel/README.md) |

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

After deployment, enter the **HTTPS address** in the desktop app, for example `https://relay.example.com`. To test the same deployment from the command line, use its WebSocket endpoint, `wss://relay.example.com/v1/relay`. See the [self-hosting guide and troubleshooting steps](docs/open-source-deployment.md).

## Local development

Use Bun 1.4.4. The full verification suite also uses Node.js 24, OpenSSL, and tar. From the repository root, run:

```sh
bun install --frozen-lockfile
bun run build
bun start
```

The server listens on `127.0.0.1:8787` by default. Leave it running and open a second terminal to test session setup and data transfer in both directions:

```sh
bun run smoke:relay ws://127.0.0.1:8787/v1/relay
```

Run `bun run verify` to build the packages, check types and formatting, run the tests, and verify that a separate project can use the packaged dependencies.

For more detail, see the [runtime and protocol reference](docs/runtime.md), [connection troubleshooting guide](docs/relay-debugging.md), [architecture overview](docs/architecture.md), and [npm release guide](docs/package-releases.md) (Simplified Chinese).
