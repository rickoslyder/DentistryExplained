/**
 * Hardened Outbound HTTP & SSRF Defense Primitive:
 * - Blocks private, loopback, link-local (169.254.169.254), CGNAT, multicast, ULA, and IPv4-mapped IPv6 IPs
 * - Blocks octal/hex/decimal integer IP encodings and embedded credentials
 * - Re-validates DNS resolutions (anti-DNS-rebinding) and EVERY redirect hop (redirect: 'manual')
 * - Enforces bounded timeout and propagates caller AbortSignal
 */

import {
  SECURITY_LIMITS,
  isAllowedOutboundScheme,
} from '@/lib/state/security-policy'

/**
 * Pure, isomorphic IPv4/IPv6 syntax validator (returns 4, 6, or 0 — matches Node net.isIP).
 */
export function detectIpVersion(input: string): 0 | 4 | 6 {
  if (!input || typeof input !== 'string') return 0
  if (parseIpv4Octets(input) !== null) return 4
  if (!input.includes(':')) return 0
  // Reject illegal characters for IPv6 (allow hex, colons, and dotted IPv4 tail)
  if (!/^[0-9a-f:.]+$/i.test(input)) return 0
  if (input.includes(':::')) return 0
  const doubleColons = input.split('::')
  if (doubleColons.length > 2) return 0

  const validateGroups = (part: string, allowIpv4Tail: boolean): number | null => {
    if (part === '') return 0
    const groups = part.split(':')
    let count = 0
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]
      if (allowIpv4Tail && i === groups.length - 1 && g.includes('.')) {
        if (parseIpv4Octets(g) === null) return null
        count += 2
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(g)) return null
        count += 1
      }
    }
    return count
  }

  if (doubleColons.length === 2) {
    const leftCount = validateGroups(doubleColons[0], false)
    const rightCount = validateGroups(doubleColons[1], true)
    if (leftCount === null || rightCount === null) return 0
    return leftCount + rightCount < 8 ? 6 : 0
  }

  const total = validateGroups(input, true)
  return total === 8 ? 6 : 0
}

export class SsrfBlockedError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super(`Outbound request blocked: ${reason}`)
    this.name = 'SsrfBlockedError'
    this.reason = reason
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

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const nums: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const n = Number(part)
    if (n < 0 || n > 255) return null
    nums.push(n)
  }
  return [nums[0], nums[1], nums[2], nums[3]]
}

function isPrivateIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  void c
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

function normalizeBracketedIp(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host
}

function expandIpv6MappedIpv4(lower: string): [number, number, number, number] | null {
  // Dotted form: ::ffff:127.0.0.1
  const dottedMatch = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/)
  if (dottedMatch) {
    return parseIpv4Octets(dottedMatch[1])
  }
  // Hex form: ::ffff:7f00:1 or 0:0:0:0:0:ffff:7f00:0001
  const hexMatch = lower.match(/^(?:::ffff:|(?:0{1,4}:){5}ffff:)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
  if (hexMatch) {
    const hi = parseInt(hexMatch[1], 16)
    const lo = parseInt(hexMatch[2], 16)
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]
  }
  return null
}

/**
 * Classifies IPv4 and IPv6 addresses (including IPv4-mapped IPv6 and numeric IP encodings).
 * Returns true if the address is private, loopback, link-local, metadata, CGNAT, ULA, or reserved.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const cleaned = normalizeBracketedIp(rawIp.trim().toLowerCase())
  if (!cleaned) return true

  // Strip IPv6 zone index (e.g., fe80::1%eth0)
  const ip = cleaned.split('%')[0]

  const ipVersion = detectIpVersion(ip)
  if (ipVersion === 4) {
    const octets = parseIpv4Octets(ip)
    if (!octets) return true
    return isPrivateIpv4Octets(octets[0], octets[1], octets[2], octets[3])
  }

  if (ipVersion === 6) {
    // Check IPv4-mapped IPv6 first
    const mapped = expandIpv6MappedIpv4(ip)
    if (mapped) {
      return isPrivateIpv4Octets(mapped[0], mapped[1], mapped[2], mapped[3])
    }

    // Unspecified (::) and loopback (::1)
    if (ip === '::' || ip === '::1' || /^(0{1,4}:){7}0{0,3}[01]$/.test(ip)) {
      return true
    }

    // Extract first 16-bit group for prefix checks
    const firstGroupHex = ip.startsWith('::') ? '0' : ip.split(':')[0]
    const firstGroup = parseInt(firstGroupHex, 16)
    if (Number.isNaN(firstGroup)) return true

    // fc00::/7 (Unique Local Addresses: fc00..fdff)
    if ((firstGroup & 0xfe00) === 0xfc00) return true
    // fe80::/10 (Link-Local: fe80..febf)
    if ((firstGroup & 0xffc0) === 0xfe80) return true
    // fec0::/10 (Deprecated Site-Local)
    if ((firstGroup & 0xffc0) === 0xfec0) return true
    // ff00::/8 (Multicast)
    if ((firstGroup & 0xff00) === 0xff00) return true
    // 2001:db8::/32 (Documentation)
    if (ip.startsWith('2001:db8:') || ip.startsWith('2001:0db8:')) return true
    // 64:ff9b::/96 (NAT64 well-known prefix — could route to private IPv4)
    if (ip.startsWith('64:ff9b:') || ip.startsWith('0064:ff9b:')) return true

    return false
  }

  // Non-canonical numeric hostnames (decimal integer, hex 0x7f000001, octal 0177.0.0.1)
  if (/^(?:0x[0-9a-f]+|\d+)$/i.test(ip) || /^0[0-7]+\./.test(ip)) {
    return true
  }

  return false
}

/**
 * Validates syntax, scheme, credentials, hostname allowlist, and static private-IP checks.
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

  if (options.allowedHosts && options.allowedHosts.length > 0) {
    const allowed = options.allowedHosts.some(
      (h) => h.toLowerCase() === hostname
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

    if (detectIpVersion(hostname) !== 0 || /^(?:0x[0-9a-f]+|\d+)$/i.test(hostname) || /^0[0-7]+\./.test(hostname)) {
      if (isPrivateOrReservedIp(hostname)) {
        throw new SsrfBlockedError(`Blocked private/reserved IP address: ${hostname}`)
      }
    }
  }

  return parsed
}

const defaultDnsResolver: DnsResolver = async (hostname: string) => {
  if (typeof window !== 'undefined') {
    // Browser environment cannot perform raw DNS lookups; rely on browser same-origin/CORS + URL checks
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
  if (literalFamily !== 0) {
    if (isPrivateOrReservedIp(cleanHost)) {
      throw new SsrfBlockedError(`Blocked private/reserved IP: ${cleanHost}`)
    }
    return [{ address: cleanHost, family: literalFamily }]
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

/**
 * Executes an HTTP/HTTPS request on Node.js pinned strictly to pre-validated IP addresses
 * via a custom `lookup` callback while preserving original `Host` header and TLS SNI `servername`.
 * Never follows redirects automatically.
 */
export async function pinnedNodeFetch(
  parsed: URL,
  pinnedAddresses: readonly DnsLookupResult[],
  fetchInit: RequestInit,
  signal: AbortSignal
): Promise<Response> {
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

  const bodyBuf = await normalizeRequestBody(fetchInit.body)
  if (bodyBuf !== null && !headersObj['content-length'] && !headersObj['Content-Length']) {
    headersObj['content-length'] = String(bodyBuf.byteLength)
  }

  const lookup = createPinnedLookup(parsed.hostname, pinnedAddresses)
  const cleanHost = normalizeBracketedIp(parsed.hostname)
  const isIpLiteral = detectIpVersion(cleanHost) !== 0

  return new Promise<Response>((resolve, reject) => {
    const reqOptions: Record<string, unknown> = {
      protocol: parsed.protocol,
      hostname: cleanHost,
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: (fetchInit.method || 'GET').toUpperCase(),
      headers: headersObj,
      lookup,
      signal,
    }

    if (isHttps && !isIpLiteral) {
      reqOptions.servername = cleanHost
    }

    const req = transport.request(reqOptions, (res) => {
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

      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer | Uint8Array) => {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      })
      res.on('end', () => {
        const nullBodyStatus = status === 101 || status === 204 || status === 205 || status === 304
        const fullBody = nullBodyStatus ? null : Buffer.concat(chunks)
        resolve(
          new Response(fullBody, {
            status,
            statusText: res.statusMessage || '',
            headers: resHeaders,
          })
        )
      })
      res.on('error', reject)
    })

    req.on('error', reject)
    if (bodyBuf !== null) {
      req.write(bodyBuf)
    }
    req.end()
  })
}

/**
 * Hardened fetch wrapper with SSRF protection, DNS IP-pinning (zero DNS-rebinding TOCTOU),
 * manual redirect hop re-validation, bounded timeouts, and AbortSignal propagation.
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
    dnsResolver = defaultDnsResolver,
    fetchImpl,
    signal: callerSignal,
    ...fetchInit
  } = options

  let currentUrl = rawUrl

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const parsed = parseAndValidateOutboundUrl(currentUrl, {
      allowHttp,
      allowedHosts,
      allowConfiguredPrivateHost,
    })

    let pinnedAddresses: DnsLookupResult[] = []
    if (!allowConfiguredPrivateHost) {
      pinnedAddresses = await assertSafeDnsResolution(parsed.hostname, dnsResolver)
    }

    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const combinedSignal = callerSignal
      ? AbortSignal.any([callerSignal, timeoutSignal])
      : timeoutSignal

    let response: Response
    if (fetchImpl) {
      response = await fetchImpl(parsed.toString(), {
        ...fetchInit,
        redirect: 'manual',
        signal: combinedSignal,
      })
    } else if (typeof window === 'undefined' && pinnedAddresses.length > 0) {
      response = await pinnedNodeFetch(parsed, pinnedAddresses, fetchInit, combinedSignal)
    } else {
      response = await fetch(parsed.toString(), {
        ...fetchInit,
        redirect: 'manual',
        signal: combinedSignal,
      })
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
        throw new SsrfBlockedError(`Exceeded maximum redirects (${maxRedirects})`)
      }
      await response.body?.cancel().catch(() => {})
      currentUrl = new URL(location, parsed).toString()
      continue
    }

    return response
  }

  throw new SsrfBlockedError('Redirect loop terminated')
}
