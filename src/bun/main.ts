import { readEnvironment } from '../config.js'
import { AccessGrantVerifier } from '../core/grant.js'
import { dnsPeers } from './peers.js'
import { BunRelayRuntime } from './runtime.js'

const settings = readEnvironment(process.env)
const accessGrant = settings.accessGrant && (await AccessGrantVerifier.create(settings.accessGrant))
const runtime = new BunRelayRuntime({
  hostname: settings.hostname,
  port: settings.port,
  config: settings.config,
  ...(accessGrant ? { accessGrant } : {}),
  ...(settings.peers
    ? {
        cluster: {
          hostname: settings.hostname,
          port: settings.peers.port,
          discover: dnsPeers(settings.peers.host, settings.peers.port),
        },
      }
    : {}),
  ...(settings.certFile && settings.keyFile
    ? { tls: { cert: Bun.file(settings.certFile), key: Bun.file(settings.keyFile) } }
    : {}),
})
console.log(
  `Cherry Relay listening at ${runtime.server.url}${accessGrant ? ` (access grants required for ${accessGrant.audience})` : ''}`,
)

const stop = () => {
  void runtime
    .stop()
    .then(() => console.log('Cherry Relay stopped', runtime.getStats()))
    .catch(() => {
      console.error('Cherry Relay shutdown failed')
      process.exitCode = 1
    })
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
