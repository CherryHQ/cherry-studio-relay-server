import { readEnvironment } from '../config.js'
import { AccessGrantVerifier } from '../core/grant.js'
import { withCapacity } from './capacity.js'
import { BunRelayRuntime } from './runtime.js'

const settings = readEnvironment(process.env)
const capacity = Bun.file('/etc/cherry-relay/capacity.json')
const config = (await capacity.exists())
  ? withCapacity(settings.config, await capacity.json())
  : settings.config
const accessGrant = settings.accessGrant && (await AccessGrantVerifier.create(settings.accessGrant))
const runtime = new BunRelayRuntime({
  hostname: settings.hostname,
  port: settings.port,
  config,
  ...(accessGrant ? { accessGrant } : {}),
  ...(settings.certFile && settings.keyFile
    ? { tls: { cert: Bun.file(settings.certFile), key: Bun.file(settings.keyFile) } }
    : {}),
})
console.log(
  `Cherry Relay listening at ${runtime.server.url}${accessGrant ? ` (access grants required for ${accessGrant.audience})` : ''} maxTargets=${config.maxTargets} maxConnections=${config.maxConnections}`,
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
