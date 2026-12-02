import { type AdmissionPolicy, validLease } from './admission.js'

export interface AdmissionEnvironment {
  RELAY_AUTH_MODE?: string
  RELAY_AUTH_URL?: string
  RELAY_AUTH_AUDIENCE?: string
  RELAY_AUTH_SERVICE_TOKEN?: string
  RELAY_AUTH_POLICY_VERSION?: string
  RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT?: string
}

const authKeys = [
  'RELAY_AUTH_URL',
  'RELAY_AUTH_AUDIENCE',
  'RELAY_AUTH_SERVICE_TOKEN',
  'RELAY_AUTH_POLICY_VERSION',
  'RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT',
] as const

/** Secrets are runtime bindings, never build-time substitutions or client credentials. */
export function admissionFromEnvironment(
  env: AdmissionEnvironment | Readonly<Record<string, string | undefined>>,
  request: (input: string, init: RequestInit) => Promise<Response> = fetch,
): AdmissionPolicy | undefined {
  if (env.RELAY_AUTH_MODE === undefined || env.RELAY_AUTH_MODE === 'open') {
    if (authKeys.some((key) => env[key] !== undefined))
      throw new Error('Relay authorization mode is required')
    return undefined
  }
  if (env.RELAY_AUTH_MODE !== 'external') throw new Error('Invalid relay authorization mode')
  let url: URL
  try {
    url = new URL(env.RELAY_AUTH_URL ?? '')
  } catch {
    throw new Error('Invalid relay authorization URL')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid relay authorization URL')
  const audience = env.RELAY_AUTH_AUDIENCE ?? ''
  const version = env.RELAY_AUTH_POLICY_VERSION ?? '1'
  const serviceToken = env.RELAY_AUTH_SERVICE_TOKEN ?? ''
  if (!/^[a-zA-Z0-9:._/-]{1,256}$/.test(audience) || !/^[a-zA-Z0-9._-]{1,64}$/.test(version))
    throw new Error('Invalid relay authorization audience or policy version')
  if (!/^[!-~]{32,2048}$/.test(serviceToken)) throw new Error('Invalid relay authorization service token')
  const limit = env.RELAY_AUTH_MAX_CONNECTIONS_PER_SUBJECT ?? '16'
  if (!/^[1-9][0-9]*$/.test(limit) || Number(limit) > 512)
    throw new Error('Invalid relay authorization connection limit')
  return {
    scope: JSON.stringify([url.href, audience, version, Number(limit)]),
    maxConnectionsPerSubject: Number(limit),
    async authorize(input, signal) {
      // Bound both response headers and body. No redirects may carry service/client credentials.
      const controller = new AbortController()
      const abort = () => controller.abort()
      signal.addEventListener('abort', abort, { once: true })
      if (signal.aborted) controller.abort()
      const timeout = setTimeout(abort, 2000)
      let cancelBody: (() => Promise<void>) | undefined
      try {
        const response = await request(url.href, {
          method: 'POST',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Authorization: `Bearer ${serviceToken}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ v: 1, audience, ...input }),
        })
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel()
          throw new Error('Relay authorization denied')
        }
        const reader = response.body.getReader()
        cancelBody = () => reader.cancel()
        const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false })
        let size = 0
        let text = ''
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          size += value.byteLength
          if (size > 4096) throw new Error('Relay authorization denied')
          text += decoder.decode(value, { stream: true })
        }
        text += decoder.decode()
        const result: unknown = JSON.parse(text)
        if (
          !validLease(result) ||
          !('v' in result) ||
          result.v !== 1 ||
          !('allowed' in result) ||
          result.allowed !== true ||
          controller.signal.aborted
        )
          throw new Error('Relay authorization denied')
        return { subject: result.subject, expiresAt: result.expiresAt }
      } catch {
        // Neither upstream errors/bodies nor input credentials enter diagnostics.
        throw new Error('Relay authorization denied')
      } finally {
        clearTimeout(timeout)
        signal.removeEventListener('abort', abort)
        controller.abort()
        await cancelBody?.().catch(() => {})
      }
    },
  }
}
