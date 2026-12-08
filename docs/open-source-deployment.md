# Self-host Cherry Relay

**English** | [简体中文](open-source-deployment.zh-CN.md)

Deploy a Relay at an HTTPS address that both your phone and desktop can reach. Enter the address on your desktop once. Your phone gets it from the pairing QR code. The default setup requires no Cherry account, subscription, or database.

## Choose a deployment

### Cloudflare Workers

Use this option if you want Cloudflare to host the Relay for you.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/CherryHQ/cherry-studio-relay-server)

Sign in to Cloudflare, connect GitHub, and deploy from the repository root with the default settings. Use `bun run build` as the build command and `bun run deploy` as the deploy command. The included configuration binds the Durable Object. Copy the Worker’s HTTPS address.

### Docker with Caddy

Use this option if you have a server with Docker Compose and a public domain. Point the domain at the server and allow inbound TCP on ports 80 and 443. From the repository root, run the following with your domain and email address:

```sh
export RELAY_DOMAIN=relay.example.com
export ACME_EMAIL=ops@example.com
docker compose -p cherry-relay \
  -f deploy/docker/compose.yml -f deploy/docker/compose.caddy.yml up -d --build
```

Caddy obtains and renews the TLS certificate. If you already run a reverse proxy, use the [loopback Compose configuration](../deploy/docker/compose.local.yml) with the [base configuration](../deploy/docker/compose.yml). Forward WebSocket upgrades on `/v1/relay` and route all connections for the hostname to the same Relay instance.

### Docker with Cloudflare Tunnel

Use this option if the Docker host can make outbound connections but cannot accept inbound traffic. [Create a remotely managed tunnel](https://developers.cloudflare.com/tunnel/get-started/) and route a public hostname to `http://relay:8787`. Set the service type to HTTP. Save the tunnel token in a private file readable by the connector container (UID 65532). From the repository root, run:

```sh
export TUNNEL_TOKEN_FILE=/absolute/private/path/relay-tunnel-token
docker compose -p cherry-relay \
  -f deploy/docker/compose.yml -f deploy/cloudflare-tunnel/compose.yml up -d --build
```

## Check the deployment

Replace `relay.example.com` with your hostname. An HTTP 200 response means the endpoint is ready:

```sh
curl --fail https://relay.example.com/readyz
```

To check that two clients can connect and transfer data in both directions, run the WebSocket test from the repository root:

```sh
bun install --frozen-lockfile
bun run build
bun run smoke:relay wss://relay.example.com/v1/relay
```

## Pair your phone

1. On your desktop, open **Settings → Device Connections**. Under **Connection method**, choose **Custom → Self-hosted Relay**.
2. Enter the HTTPS address in **Relay server address**, for example `https://relay.example.com`. Select **Save**, then **Connect**.
3. When the desktop shows **Connected via Relay**, select **Pair a phone** (or **Continue to scan** during setup). On your phone, open **Device Connections → Scan QR code**. Match the verification codes, choose the permissions on the desktop, and select **Approve**.
4. To test across networks, switch the phone to mobile data, open the paired desktop, and try a feature you approved.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| The desktop rejects the address | Enter an HTTPS origin with a hostname and optional port. Remove any path, query string, or credentials. The `wss://…/v1/relay` form is for the command-line test. |
| The address is saved but the desktop is disconnected | Select **Connect** and wait for **Connected via Relay** before opening the pairing code. |
| The readiness check passes but the desktop cannot connect | Run the WebSocket test from an external network. Check the public certificate, WebSocket upgrades on `/v1/relay`, and whether a proxy or browser challenge is blocking the connection. |
| The pairing invitation expired | Refresh the QR code on the desktop and scan it again. |
