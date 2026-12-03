/**
 * Hardened Outbound HTTP & SSRF Defense Primitive:
 * - Canonical 8-hextet IPv6 & strict IPv4 classification blocking private, loopback, link-local
 *   (169.254.169.254), CGNAT, multicast, ULA, IPv4-compatible/mapped/translated, NAT64, 6to4,
 *   Teredo, discard-only, and non-canonical numeric/octal/hex/shorthand IPv4 encodings
 * - Fail-closed host allowlisting (empty allowedHosts rejects all hosts)
 * - Re-validates DNS resolutions (anti-DNS-rebinding) and EVERY redirect hop (redirect: 'manual')
 * - Strips sensitive headers on cross-origin redirects or HTTPS->HTTP downgrades
 * - Rewrites POST->GET and strips body/content headers on 301/302/303 redirects
 * - Never carries allowConfiguredPrivateHost across redirect hops
 * - Isolated keepAlive:false per-request Agent (prevents Node 22 http.globalAgent socket reuse bypass)
 * - Bounded streaming response body with end-to-end deadline & AbortSignal across full body read
 */

import {
  SECURITY_LIMITS,
  isAllowedOutboundScheme,
} from '@/lib/state/security-policy'

export class SsrfBlockedError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(`Outbound request blocked: ${reason}`)
    this.name = 'SsrfBlockedError'
    this.reason = reason
  }
}

export class ResponseTooLargeError extends Error {
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`Outbound response body exceeds maximum size of ${maxBytes} bytes`)
    this.name = 'ResponseTooLargeError'
    this.maxBytes = maxBytes
  }
}

export interface DnsLookupResult {
  address: string
  family: number
}

export type DnsResolver = (hostname: string) => Promise<DnsLookupResult[]>

export interface OutboundUrlValidationOptions {
  allowHttp?: boolean
  allowedHosts?: readonly string[]
  allowConfiguredPrivateHost?: boolean
}

export interface SafeFetchOptions extends RequestInit, OutboundUrlValidationOptions {
  timeoutMs?: number
  maxRedirects?: number
  maxResponseBytes?: number
  dnsResolver?: DnsResolver
  fetchImpl?: typeof fetch
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
  '169.254.169.254',
])

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.home.arpa',
]

const SENSITIVE_REDIRECT_HEADERS = [
  'authorization',
  'proxy-authorization',
  'cookie',
  'x-api-key',
  'api-key',
  'x-goog-api-key',
  'host',
] as const

const BODY_CONTENT_HEADERS = [
  'content-length',
  'content-type',
  'content-encoding',
  'content-language',
  'content-location',
] as const

/**
 * Strict canonical dotted-quad IPv4 parser (rejects leading zeros such as 0177.0.0.1).
 */
function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

/**
 * Detects non-canonical numeric IPv4 representations:
 * - integer / hex / octal single token: 2130706433, 0x7f000001, 017700000001
 * - shorthand 2-part or 3-part: 127.1, 127.0.1, 169.254.43518
 * - 4-part with octal or hex segments: 0177.0.0.1, 127.0x0.0.1, 0x7f.0.0.1, 127.00.0.1
 */
function isNonCanonicalNumericIpv4(host: string): boolean {
  if (!host || host.includes(':')) return false
  // Strip single trailing dot if present
  const candidate = host.endsWith('.') ? host.slice(0, -1) : host
  if (!candidate) return false
  const parts = candidate.split('.')
  if (parts.length < 1 || parts.length > 4) return false

  // Every segment must be a decimal, octal, or hex integer
  for (const part of parts) {
    if (!/^(?:0x[0-9a-f]+|0[0-7]*|[1-9]\d*)$/i.test(part)) {
      return false
    }
  }

  // If it's a strict canonical 4-part decimal IPv4, it's NOT non-canonical
  if (parseIpv4Octets(candidate) !== null) {
    return false
  }

  return true
}

/**
 * Canonical IPv6 parser expanding any valid IPv6 literal (with or without `::`
 * and/or dotted-quad IPv4 tail) into an exact 8-hextet Uint16Array.
 */
export function parseIpv6Hextets(input: string): Uint16Array | null {
  if (!input || typeof input !== 'string') return null
  if (!input.includes(':')) return null
  if (!/^[0-9a-f:.]+$/i.test(input)) return null
  if (input.includes(':::')) return null

  const doubleColons = input.split('::')
  if (doubleColons.length > 2) return null

  const parseGroups = (part: string, allowIpv4Tail: boolean): number[] | null => {
    if (part === '') return []
    const groups = part.split(':')
    const out: number[] = []
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]
      if (allowIpv4Tail && i === groups.length - 1 && g.includes('.')) {
        const octets = parseIpv4Octets(g)
        if (!octets) return null
        out.push(((octets[0] << 8) | octets[1]) & 0xffff)
        out.push(((octets[2] << 8) | octets[3]) & 0xffff)
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
        out.push(parseInt(g, 16) & 0xffff)
      }
    }
    return out
  }

  if (doubleColons.length === 2) {
    const left = parseGroups(doubleColons[0], false)
    const right = parseGroups(doubleColons[1], true)
    if (!left || !right) return null
    const missing = 8 - (left.length + right.length)
    if (missing <= 0) return null
    const hextets = new Uint16Array(8)
    for (let i = 0; i < left.length; i++) hextets[i] = left[i]
    for (let i = 0; i < right.length; i++) hextets[left.length + missing + i] = right[i]
    return hextets
  }

  const all = parseGroups(input, true)
  if (!all || all.length !== 8) return null
  return Uint16Array.from(all)
}

/**
 * Pure, isomorphic IPv4/IPv6 syntax validator (returns 4, 6, or 0 — matches Node net.isIP).
 */
export function detectIpVersion(input: string): 0 | 4 | 6 {
  if (!input || typeof input !== 'string') return 0
  if (parseIpv4Octets(input) !== null) return 4
  if (parseIpv6Hextets(input) !== null) return 6
  return 0
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  void d
  if (a === 0) return true // 0.0.0.0/8 ("this host")
  if (a === 10) return true // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 (benchmark)
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved / broadcast
  return false
}

function isPrivateEmbeddedIpv4FromHextets(hi: number, lo: number): boolean {
  return isPrivateIpv4Octets((hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff)
}

function normalizeBracketedIp(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

/**
 * Classifies IPv4 and IPv6 addresses (using full canonical 8-hextet expansion for IPv6
 * and rejecting non-canonical numeric IPv4 encodings).
 * Returns true if the address is private, loopback, link-local, metadata, CGNAT, ULA, or reserved.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = normalizeBracketedIp(rawIp.trim().toLowerCase())
  if (!cleaned) return true

  // Strip IPv6 zone index (e.g., fe80::1%eth0)
  const ip = cleaned.split('%')[0]
  if (!ip) return true

  const ipv4 = parseIpv4Octets(ip)
  if (ipv4) {
    return isPrivateIpv4Octets(ipv4[0], ipv4[1], ipv4[2], ipv4[3])
  }

  const h = parseIpv6Hextets(ip)
  if (h) {
    // ::/96 — includes ::/128 (unspecified), ::1/128 (loopback), and deprecated IPv4-compatible (::127.0.0.1, ::a9fe:a9fe)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
      return true
    }

    // ::ffff:0:0/96 — IPv4-mapped IPv6 (e.g., ::ffff:127.0.0.1, 0:0:0:0:0:ffff:169.254.169.254, 0::ffff:7f00:1)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
      return isPrivateEmbeddedIpv4FromHextets(h[6], h[7])
    }

    // ::ffff:0:0:0/96 — RFC 2765 IPv4-translated (e.g., ::ffff:0:127.0.0.1, ::ffff:0:a9fe:a9fe)
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
      return true
    }

    // 64:ff9b::/96 (RFC 6052 NAT64 well-known) and 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
    if (h[0] === 0x0064 && h[1] === 0xff9b) {
      if (h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true
      if (h[2] === 0x0001) return true
    }

    // 100::/64 — RFC 6666 Discard-Only
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
      return true
    }

    // 2001::/32 (Teredo), 2001:2::/48 (Benchmarking), 2001:10::/28 & 2001:20::/28 (ORCHID), 2001:db8::/32 (Documentation)
    if (h[0] === 0x2001) {
      if (h[1] === 0x0000) return true
      if (h[1] === 0x0002 && h[2] === 0x0000) return true
      if ((h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020) return true
      if (h[1] === 0x0db8) return true
    }

    // 2002::/16 — 6to4 (deprecated RFC 7526, embeds IPv4 in h[1..2])
    if (h[0] === 0x2002) {
      return true
    }

    // fc00::/7 — Unique Local Addresses (fc00..fdff)
    if ((h[0] & 0xfe00) === 0xfc00) return true
    // fe80::/10 — Link-Local (fe80..febf)
    if ((h[0] & 0xffc0) === 0xfe80) return true
    // fec0::/10 — Deprecated Site-Local
    if ((h[0] & 0xffc0) === 0xfec0) return true
    // ff00::/8 — Multicast
    if ((h[0] & 0xff00) === 0xff00) return true

    return false
  }

  // Reject any non-canonical numeric IPv4 form (127.1, 127.0.1, 169.254.43518, 0177.0.0.1, 0x7f.0.0.1, 2130706433)
  if (isNonCanonicalNumericIpv4(ip)) {
    return true
  }

  return false
}

/**
 * Validates syntax, scheme, credentials, fail-closed hostname allowlist, and static private-IP checks.
 */
export function parseAndValidateOutboundUrl(
  rawUrl: string,
  options: OutboundUrlValidationOptions = {}
): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new SsrfBlockedError('Empty URL')
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl.trim())
  } catch {
    throw new SsrfBlockedError('Invalid URL syntax')
  }

  if (!isAllowedOutboundScheme(parsed.protocol)) {
    throw new SsrfBlockedError(`Disallowed URL scheme: ${parsed.protocol}`)
  }

  if (parsed.protocol === 'http:' && !options.allowHttp) {
    throw new SsrfBlockedError('Plaintext HTTP is not permitted for this outbound request')
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError('Embedded URL credentials are not permitted')
  }

  const hostname = normalizeBracketedIp(parsed.hostname.toLowerCase())
  if (!hostname) {
    throw new SsrfBlockedError('Missing hostname')
  }

  // Fail closed whenever allowedHosts is explicitly provided (including an empty array)
  if (options.allowedHosts !== undefined) {
    const allowed = options.allowedHosts.some(
      (h) => normalizeBracketedIp(h.trim().toLowerCase()) === hostname
    )
    if (!allowed) {
      throw new SsrfBlockedError(`Host is not in allowlist: ${hostname}`)
    }
  }

  if (!options.allowConfiguredPrivateHost) {
    if (
      BLOCKED_HOSTNAMES.has(hostname) ||
      BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => hostname.endsWith(suffix))
    ) {
      throw new SsrfBlockedError(`Blocked internal hostname: ${hostname}`)
    }

    if (detectIpVersion(hostname) !== 0 || isNonCanonicalNumericIpv4(hostname)) {
      if (isPrivateOrReservedIp(hostname)) {
        throw new SsrfBlockedError(`Blocked private/reserved IP address: ${hostname}`)
      }
    }
  }

  return parsed
}

const defaultDnsResolver: DnsResolver = async (hostname: string) => {
  if (typeof window !== 'undefined') {
    return []
  }
  const dnsMod = await import(/* webpackIgnore: true */ 'node:dns/promises')
  return dnsMod.lookup(hostname, { all: true, verbatim: true })
}

/**
 * Resolves DNS A/AAAA records and rejects if any resolved IP is private or reserved.
 */
export async function assertSafeDnsResolution(
  hostname: string,
  resolver: DnsResolver = defaultDnsResolver
): Promise<DnsLookupResult[]> {
  const cleanHost = normalizeBracketedIp(hostname.toLowerCase())

  const literalFamily = detectIpVersion(cleanHost)
  if (literalFamily !== 0 || isNonCanonicalNumericIpv4(cleanHost)) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP: ${cleanHost}`)
    }
    return [{ address: cleanHost, family: literalFamily || 4 }]
  }

  if (typeof window !== 'undefined' && resolver === defaultDnsResolver) {
    return []
  }

  let records: DnsLookupResult[]
  try {
    records = await resolver(cleanHost)
  } catch {
    throw new SsrfBlockedError(`DNS resolution failed for ${cleanHost}`)
  }

  if (!records || records.length === 0) {
    throw new SsrfBlockedError(`No DNS records found for ${cleanHost}`)
  }

  const validated: DnsLookupResult[] = []
  for (const rec of records) {
    if (isPrivateOrReservedIp(rec.address)) {
      throw new SsrfBlockedError(`DNS resolved to private/reserved IP: ${rec.address}`)
    }
    const family = rec.family === 6 ? 6 : 4
    validated.push({ address: rec.address, family })
  }

  return validated
}

export type PinnedLookupCallback = (
  err: Error | null,
  address: string | DnsLookupResult[],
  family?: number
) => void

export type PinnedLookupFn = (
  hostname: string,
  options: { all?: boolean; family?: number } | number | PinnedLookupCallback,
  callback?: PinnedLookupCallback
) => void

/**
 * Builds a Node.js net/http/https `lookup` callback pinned strictly to pre-validated
 * DNS addresses for `expectedHostname`, eliminating TOCTOU DNS-rebinding windows.
 */
export function createPinnedLookup(
  expectedHostname: string,
  pinnedAddresses: readonly DnsLookupResult[]
): PinnedLookupFn {
  const expectedLower = normalizeBracketedIp(expectedHostname.toLowerCase())
  if (pinnedAddresses.length === 0) {
    throw new SsrfBlockedError(`No pinned IP addresses available for ${expectedHostname}`)
  }

  return (hostname, optionsOrCb, maybeCb) => {
    const cb: PinnedLookupCallback =
      typeof optionsOrCb === 'function' ? optionsOrCb : (maybeCb as PinnedLookupCallback)
    const opts = typeof optionsOrCb === 'object' && optionsOrCb !== null ? optionsOrCb : {}
    const requestedLower = normalizeBracketedIp(hostname.toLowerCase())

    if (requestedLower !== expectedLower) {
      cb(new SsrfBlockedError(`Unexpected DNS lookup host '${hostname}' (expected '${expectedHostname}')`), '')
      return
    }

    if (opts.all) {
      cb(
        null,
        pinnedAddresses.map((r) => ({ address: r.address, family: r.family }))
      )
      return
    }

    const preferred =
      (opts.family === 4 || opts.family === 6
        ? pinnedAddresses.find((r) => r.family === opts.family)
        : undefined) ?? pinnedAddresses[0]

    cb(null, preferred.address, preferred.family)
  }
}

async function normalizeRequestBody(body: BodyInit | null | undefined): Promise<Buffer | null> {
  if (body === null || body === undefined) return null
  if (typeof body === 'string') return Buffer.from(body, 'utf8')
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), 'utf8')
  if (body instanceof ArrayBuffer) return Buffer.from(body)
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength)
  }
  if (typeof Blob !== 'undefined' && body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer())
  }
  if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value) chunks.push(value)
      }
    } finally {
      reader.releaseLock()
    }
    return Buffer.concat(chunks)
  }
  return Buffer.from(String(body), 'utf8')
}

function makeAbortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  return Object.assign(new Error(typeof reason === 'string' ? reason : 'The operation was aborted.'), {
    name: 'AbortError',
  })
}

/**
 * Wraps a Response's ReadableStream body so maxResponseBytes and signal abort are enforced
 * across the entire body read even for custom fetchImpl / native fetch fallbacks.
 */
function wrapBoundedResponse(
  response: Response,
  maxResponseBytes: number,
  signal: AbortSignal
): Response {
  const status = response.status
  const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304
  if (nullBodyStatus || !response.body) {
    return response
  }

  const upstreamReader = response.body.getReader()
  let totalBytes = 0
  let closed = false

  const boundedStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const onAbort = () => {
        if (closed) return
        closed = true
        void upstreamReader.cancel().catch(() => {})
        try {
          controller.error(makeAbortError(signal))
        } catch {
          // Stream already closed/errored
        }
      }
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
    },
    async pull(controller) {
      if (closed) return
      if (signal.aborted) {
        closed = true
        await upstreamReader.cancel().catch(() => {})
        controller.error(makeAbortError(signal))
        return
      }
      try {
        const { done, value } = await upstreamReader.read()
        if (done) {
          closed = true
          controller.close()
          return
        }
        if (value && value.byteLength > 0) {
          totalBytes += value.byteLength
          if (totalBytes > maxResponseBytes) {
            closed = true
            await upstreamReader.cancel().catch(() => {})
            controller.error(new ResponseTooLargeError(maxResponseBytes))
            return
          }
          controller.enqueue(value)
        }
      } catch (err) {
        if (!closed) {
          closed = true
          controller.error(err)
        }
      }
    },
    async cancel() {
      closed = true
      await upstreamReader.cancel().catch(() => {})
    },
  })

  return new Response(boundedStream, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

/**
 * Executes an HTTP/HTTPS request on Node.js pinned strictly to pre-validated IP addresses
 * via a custom `lookup` callback and an isolated `keepAlive: false` Agent (preventing
 * Node 22 `http.globalAgent` keep-alive socket reuse from bypassing `lookup`), while
 * streaming the response body under a hard `maxResponseBytes` cap and keeping `signal`
 * active across the entire response body read. Never follows redirects automatically.
 */
export async function pinnedNodeFetch(
  parsed: URL,
  pinnedAddresses: readonly DnsLookupResult[],
  fetchInit: RequestInit,
  signal: AbortSignal,
  maxResponseBytes: number = SECURITY_LIMITS.maxOutboundResponseBytes
): Promise<Response> {
  if (signal.aborted) {
    throw makeAbortError(signal)
  }

  const isHttps = parsed.protocol === 'https:'
  const transport = isHttps
    ? await import(/* webpackIgnore: true */ 'node:https')
    : await import(/* webpackIgnore: true */ 'node:http')

  const headersObj: Record<string, string> = {}
  const incomingHeaders = new Headers(fetchInit.headers)
  incomingHeaders.forEach((value, key) => {
    headersObj[key] = value
  })
  if (!headersObj['host'] && !headersObj['Host']) {
    headersObj['host'] = parsed.host
  }
  headersObj['connection'] = 'close'

  const bodyBuf = await normalizeRequestBody(fetchInit.body)
  if (bodyBuf !== null && !headersObj['content-length'] && !headersObj['Content-Length']) {
    headersObj['content-length'] = String(bodyBuf.byteLength)
  }

  const lookup = createPinnedLookup(parsed.hostname, pinnedAddresses)
  const cleanHost = normalizeBracketedIp(parsed.hostname)
  const isIpLiteral = detectIpVersion(cleanHost) !== 0

  // Isolated non-keep-alive Agent guarantees http.globalAgent / https.globalAgent
  // can NEVER reuse a pooled socket across lookups.
  const isolatedAgent = new transport.Agent({ keepAlive: false })

  return new Promise<Response>((resolve, reject) => {
    let settled = false

    const destroyAgent = () => {
      try {
        isolatedAgent.destroy()
      } catch {
        // Ignore cleanup errors
      }
    }

    const reqOptions: Record<string, unknown> = {
      protocol: parsed.protocol,
      hostname: cleanHost,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: (fetchInit.method || 'GET').toUpperCase(),
      headers: headersObj,
      lookup,
      agent: isolatedAgent,
    }

    if (isHttps && !isIpLiteral) {
      reqOptions.servername = cleanHost
    }

    const req = transport.request(reqOptions)

    const onPreResponseAbort = () => {
      if (settled) return
      settled = true
      req.destroy()
      destroyAgent()
      reject(makeAbortError(signal))
    }

    if (signal.aborted) {
      onPreResponseAbort()
      return
    }
    signal.addEventListener('abort', onPreResponseAbort, { once: true })

    req.on('error', (err) => {
      if (settled) return
      settled = true
      signal.removeEventListener('abort', onPreResponseAbort)
      destroyAgent()
      reject(signal.aborted ? makeAbortError(signal) : err)
    })

    req.on('response', (res) => {
      if (settled) {
        res.destroy()
        destroyAgent()
        return
      }
      settled = true
      signal.removeEventListener('abort', onPreResponseAbort)

      const status = res.statusCode ?? 500
      const resHeaders = new Headers()
      for (const [key, val] of Object.entries(res.headers)) {
        if (val === undefined) continue
        if (Array.isArray(val)) {
          for (const v of val) resHeaders.append(key, v)
        } else {
          resHeaders.set(key, val)
        }
      }

      const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304
      if (nullBodyStatus) {
        res.resume()
        res.on('end', destroyAgent)
        res.on('close', destroyAgent)
        resolve(
          new Response(null, {
            status,
            statusText: res.statusMessage || '',
            headers: resHeaders,
          })
        )
        return
      }

      // Pause immediately until ReadableStream consumer pulls chunks
      res.pause()

      let bytesRead = 0
      let streamClosed = false
      let onBodyAbort: (() => void) | null = null

      const cleanup = () => {
        if (onBodyAbort) {
          signal.removeEventListener('abort', onBodyAbort)
          onBodyAbort = null
        }
        destroyAgent()
      }

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const failStream = (err: unknown) => {
            if (streamClosed) return
            streamClosed = true
            res.destroy()
            req.destroy()
            cleanup()
            try {
              controller.error(err)
            } catch {
              // Stream already closed/errored
            }
          }

          onBodyAbort = () => {
            failStream(makeAbortError(signal))
          }

          if (signal.aborted) {
            onBodyAbort()
            return
          }
          signal.addEventListener('abort', onBodyAbort, { once: true })

          res.on('data', (chunk: Buffer | Uint8Array) => {
            if (streamClosed) return
            bytesRead += chunk.byteLength
            if (bytesRead > maxResponseBytes) {
              failStream(new ResponseTooLargeError(maxResponseBytes))
              return
            }
            const view = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            // Copy slice so Node's slab Buffer isn't retained unnecessarily
            controller.enqueue(new Uint8Array(view))
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              res.pause()
            }
          })

          res.on('end', () => {
            if (streamClosed) return
            streamClosed = true
            cleanup()
            try {
              controller.close()
            } catch {
              // Already closed
            }
          })

          res.on('error', (err) => {
            failStream(signal.aborted ? makeAbortError(signal) : err)
          })

          res.on('aborted', () => {
            failStream(
              signal.aborted
                ? makeAbortError(signal)
                : new Error('Upstream response stream aborted prematurely')
            )
          })

          res.on('close', () => {
            if (!streamClosed) {
              if (res.complete) {
                streamClosed = true
                cleanup()
                try {
                  controller.close()
                } catch {
                  // Already closed
                }
              } else {
                failStream(
                  signal.aborted
                    ? makeAbortError(signal)
                    : new Error('Upstream connection closed prematurely')
                )
              }
            }
          })
        },
        pull() {
          if (!streamClosed) {
            res.resume()
          }
        },
        cancel() {
          streamClosed = true
          res.destroy()
          req.destroy()
          cleanup()
        },
      })

      resolve(
        new Response(stream, {
          status,
          statusText: res.statusMessage || '',
          headers: resHeaders,
        })
      )
    })

    if (bodyBuf !== null) {
      req.write(bodyBuf)
    }
    req.end()
  })
}

/**
 * Helper to derive safeFetch options for a configured internal/external proxy URL
 * (such as LITELLM_PROXY_URL). Fails closed with an empty allowlist if proxyUrl is invalid.
 */
export function buildConfiguredProxyFetchOptions(
  proxyUrl: string | null | undefined,
  extra: SafeFetchOptions = {}
): SafeFetchOptions {
  if (!proxyUrl || typeof proxyUrl !== 'string') {
    return {
      ...extra,
      allowedHosts: [],
      allowHttp: false,
      allowConfiguredPrivateHost: false,
    }
  }
  try {
    const parsed = new URL(proxyUrl.trim())
    const host = normalizeBracketedIp(parsed.hostname.toLowerCase())
    if (!host) {
      return {
        ...extra,
        allowedHosts: [],
        allowHttp: false,
        allowConfiguredPrivateHost: false,
      }
    }
    const isPrivate =
      BLOCKED_HOSTNAMES.has(host) ||
      BLOCKED_HOSTNAME_SUFFIXES.some((s) => host.endsWith(s)) ||
      isPrivateOrReservedIp(host)
    return {
      ...extra,
      allowedHosts: [host],
      allowHttp: parsed.protocol === 'http:',
      allowConfiguredPrivateHost: isPrivate,
    }
  } catch {
    return {
      ...extra,
      allowedHosts: [],
      allowHttp: false,
      allowConfiguredPrivateHost: false,
    }
  }
}

/**
 * Hardened fetch wrapper with SSRF protection, DNS IP-pinning (zero DNS-rebinding TOCTOU),
 * isolated non-keep-alive sockets, manual redirect hop re-validation (with cross-origin
 * credential stripping, 301/302/303 POST->GET rewrite, and zero private-host carry-over),
 * bounded streaming response size, and single end-to-end deadline + AbortSignal across full read.
 */
export async function safeFetch(
  rawUrl: string,
  options: SafeFetchOptions = {}
): Promise<Response> {
  const {
    allowHttp = false,
    allowedHosts,
    allowConfiguredPrivateHost = false,
    timeoutMs = SECURITY_LIMITS.defaultFetchTimeoutMs,
    maxRedirects = SECURITY_LIMITS.maxRedirects,
    maxResponseBytes = SECURITY_LIMITS.maxOutboundResponseBytes,
    dnsResolver = defaultDnsResolver,
    fetchImpl,
    signal: callerSignal,
    ...initialFetchInit
  } = options

  // Single end-to-end deadline across ALL redirect hops AND response body read
  const deadlineMs = Date.now() + Math.max(1, timeoutMs)
  const overallTimeoutSignal = AbortSignal.timeout(Math.max(1, timeoutMs))
  const combinedSignal = callerSignal
    ? AbortSignal.any([callerSignal, overallTimeoutSignal])
    : overallTimeoutSignal

  let currentUrl = rawUrl
  let hopMethod = (initialFetchInit.method || 'GET').toUpperCase()
  const hopHeaders = new Headers(initialFetchInit.headers)
  let hopBody = initialFetchInit.body
  let hopAllowConfiguredPrivateHost = allowConfiguredPrivateHost

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (combinedSignal.aborted || Date.now() >= deadlineMs) {
      throw makeAbortError(combinedSignal)
    }

    const parsed = parseAndValidateOutboundUrl(currentUrl, {
      allowHttp,
      allowedHosts,
      allowConfiguredPrivateHost: hopAllowConfiguredPrivateHost,
    })

    let pinnedAddresses: DnsLookupResult[] = []
    if (!hopAllowConfiguredPrivateHost) {
      pinnedAddresses = await assertSafeDnsResolution(parsed.hostname, dnsResolver)
    }

    const hopInit: RequestInit = {
      ...initialFetchInit,
      method: hopMethod,
      headers: hopHeaders,
      body: hopBody,
    }

    let response: Response
    if (fetchImpl) {
      const rawResp = await fetchImpl(parsed.toString(), {
        ...hopInit,
        redirect: 'manual',
        signal: combinedSignal,
      })
      response = wrapBoundedResponse(rawResp, maxResponseBytes, combinedSignal)
    } else if (typeof window === 'undefined' && pinnedAddresses.length > 0) {
      response = await pinnedNodeFetch(
        parsed,
        pinnedAddresses,
        hopInit,
        combinedSignal,
        maxResponseBytes
      )
    } else {
      const rawResp = await fetch(parsed.toString(), {
        ...hopInit,
        redirect: 'manual',
        signal: combinedSignal,
      })
      response = wrapBoundedResponse(rawResp, maxResponseBytes, combinedSignal)
    }

    // Check redirect responses (301, 302, 303, 307, 308)
    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location')
      if (!location) {
        return response
      }
      if (hop === maxRedirects) {
        await response.body?.cancel().catch(() => {})
        throw new SsrfBlockedError(`Exceeded maximum redirects (${maxRedirects})`)
      }

      let nextParsed: URL
      try {
        nextParsed = new URL(location, parsed)
      } catch {
        await response.body?.cancel().catch(() => {})
        throw new SsrfBlockedError('Invalid redirect Location URL')
      }

      await response.body?.cancel().catch(() => {})

      const isCrossOrigin = nextParsed.origin !== parsed.origin
      const isDowngrade = parsed.protocol === 'https:' && nextParsed.protocol === 'http:'

      // Always drop stale Host header so next hop sets Host for nextParsed.host
      hopHeaders.delete('host')

      // Strip all sensitive credential headers on cross-origin redirect OR HTTPS->HTTP downgrade
      if (isCrossOrigin || isDowngrade) {
        for (const hName of SENSITIVE_REDIRECT_HEADERS) {
          hopHeaders.delete(hName)
        }
      }

      // NEVER carry allowConfiguredPrivateHost across ANY redirect hop
      hopAllowConfiguredPrivateHost = false

      // RFC 9110: 303 rewrites any non-GET/HEAD method to GET; 301/302 rewrite POST to GET
      if (
        (response.status === 303 && hopMethod !== 'GET' && hopMethod !== 'HEAD') ||
        ((response.status === 301 || response.status === 302) && hopMethod === 'POST')
      ) {
        hopMethod = 'GET'
        hopBody = undefined
        for (const hName of BODY_CONTENT_HEADERS) {
          hopHeaders.delete(hName)
        }
      }

      currentUrl = nextParsed.toString()
      continue
    }

    return response
  }

  throw new SsrfBlockedError('Redirect loop terminated')
}
