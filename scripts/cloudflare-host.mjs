import { dirname } from 'node:path'
// Miniflare's Node runtime owns workerd; the Bun test driver owns all actual WebSocket clients.
import { createInterface } from 'node:readline'

import { convertV4MiniflareOptions, Miniflare } from 'miniflare'

const authenticated = process.argv[3] === 'auth'
let authRequests = 0
const authOptions = authenticated
  ? {
      bindings: {
        RELAY_AUTH_MODE: 'external',
        RELAY_AUTH_URL: 'https://policy.example/authorize',
        RELAY_AUTH_AUDIENCE: 'native-relay',
        RELAY_AUTH_SERVICE_TOKEN: 'native-service-token'.repeat(2),
      },
      outboundService: async (request) => {
        authRequests++
        const body = await request.json()
        if (
          request.url !== 'https://policy.example/authorize' ||
          request.method !== 'POST' ||
          request.headers.get('authorization') !== `Bearer ${'native-service-token'.repeat(2)}` ||
          body.v !== 1 ||
          body.audience !== 'native-relay' ||
          !['listen', 'connect', 'attach'].includes(body.action) ||
          !/^[a-f0-9]{64}$/.test(body.targetId) ||
          'hostKey' in body ||
          'ticket' in body ||
          !['native-relay-token', 'short-relay-token'].includes(body.credential)
        ) {
          return new Response(null, { status: 403 })
        }
        return Response.json({
          v: 1,
          allowed: true,
          subject: 'native-user',
          expiresAt: Date.now() + (body.credential === 'short-relay-token' ? 1000 : 3600_000),
        })
      },
    }
  : {}
const mf = new Miniflare(
  convertV4MiniflareOptions({
    name: 'relay-check',
    ...authOptions,
    modules: true,
    scriptPath: process.argv[2],
    modulesRoot: dirname(process.argv[2]),
    compatibilityDate: '2026-11-04',
    host: '127.0.0.1',
    port: 0,
    cf: false,
    // stdout is the test driver's JSON command channel; Worker diagnostics belong on stderr.
    handleStructuredLogs: ({ message }) => process.stderr.write(`${message}\n`),
    durableObjects: { RELAY: { className: 'RelayObject', useSQLite: true } },
  }),
)
const output = (value) => process.stdout.write(`${JSON.stringify(value)}\n`)
try {
  const url = await mf.ready
  output({ url: url.href })
  for await (const line of createInterface({ input: process.stdin })) {
    const command = JSON.parse(line)
    if (command.type === 'dispose') break
    try {
      if (command.type === 'evict') {
        await mf.unsafeEvictDurableObject('relay-check', 'RelayObject', {
          name: 'relay-v1',
          webSockets: 'hibernate',
        })
      } else if (command.type !== 'inspect') throw new Error('Unknown test command')
      output({ ...(await (await fetch(new URL('/__test/stats', url))).json()), authRequests })
    } catch (error) {
      output({ error: String(error) })
    }
  }
} finally {
  await mf.dispose()
}
