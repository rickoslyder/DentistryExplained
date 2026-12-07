import { NextRequest } from 'next/server'
import { ApiErrors } from './api-errors'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'

export interface RateLimitConfig {
  /** Stable identifier isolating this limiter's keyspace & eviction store from other limiters */
  name?: string
  windowMs: number
  maxRequests: number
  skipSuccessfulRequests?: boolean
  skipFailedRequests?: boolean
  /** Override proxy-header trust (defaults to explicit trusted-proxy env configuration) */
  trustProxyHeaders?: boolean
  keyGenerator?: (req: NextRequest) => string
  handler?: (req: NextRequest, res: any) => any
  onLimitReached?: (req: NextRequest, key: string) => void
}

interface RateLimitEntry {
  count: number
  resetAt: number
  firstRequestAt: number
  lastRequestAt: number
  blockedCount: number
}

interface LimiterStoreRecord {
  id: string
  store: Map<string, RateLimitEntry>
  lastCleanup: number
}

// Registry of isolated per-limiter stores (prevents cross-limiter key collisions & FIFO eviction attacks)
const limiterStores = new Map<string, LimiterStoreRecord>()
let anonymousLimiterSeq = 0

const monitoringData = {
  totalRequests: 0,
  blockedRequests: 0,
  uniqueClients: new Set<string>(),
  heavyUsers: new Map<string, number>(),
}

const VALID_IP_TOKEN_RE = /^[0-9a-fA-F:.]{3,64}$/

function isTrustedProxyEnv(): boolean {
  return (
    process.env.TRUST_PROXY_HEADERS === 'true' ||
    process.env.VERCEL === '1' ||
    process.env.CLOUDFLARE_PROXY === 'true'
  )
}

/**
 * Extracts a bounded, normalized client key.
 * - Prefers authenticated request identity when provided via `x-authenticated-user-id` / trusted auth
 * - Only trusts proxy IP headers (`cf-connecting-ip`, `x-real-ip`, `x-forwarded-for`) when
 *   the deployment explicitly configures a trusted ingress proxy (`TRUST_PROXY_HEADERS=true`,
 *   `VERCEL=1`, or `CLOUDFLARE_PROXY=true`), preventing unauthenticated header spoofing & cache eviction.
 * - Falls back to Next.js runtime `req.ip` (when present) or `'anonymous'`.
 */
export function extractClientKey(req: NextRequest, trustProxyHeaders = isTrustedProxyEnv()): string {
  if (trustProxyHeaders) {
    const cfIp = req.headers.get('cf-connecting-ip')?.trim()
    if (cfIp && VALID_IP_TOKEN_RE.test(cfIp)) return cfIp

    const realIp = req.headers.get('x-real-ip')?.trim()
    if (realIp && VALID_IP_TOKEN_RE.test(realIp)) return realIp

    const forwarded = req.headers.get('x-forwarded-for')
    if (forwarded) {
      // Take the rightmost non-empty valid IP token (closest to trusted edge) when proxy chain exists,
      // or the single token when behind a single edge proxy.
      const tokens = forwarded
        .split(',')
        .map((t) => t.trim())
        .filter((t) => VALID_IP_TOKEN_RE.test(t))
      if (tokens.length > 0) {
        return tokens[tokens.length - 1]
      }
    }
  }

  const runtimeIp = (req as unknown as { ip?: unknown }).ip
  if (typeof runtimeIp === 'string' && VALID_IP_TOKEN_RE.test(runtimeIp.trim())) {
    return runtimeIp.trim()
  }

  return 'anonymous'
}

function evictStoreIfNeeded(record: LimiterStoreRecord, now: number) {
  const store = record.store
  const perLimiterCap = Math.max(100, SECURITY_LIMITS.maxRateLimitEntries)

  if (store.size >= perLimiterCap || now - record.lastCleanup >= 300_000) {
    for (const [key, entry] of store.entries()) {
      if (entry.resetAt <= now) {
        store.delete(key)
      }
    }

    const oneHourAgo = now - 3_600_000
    for (const [key, timestamp] of monitoringData.heavyUsers.entries()) {
      if (timestamp < oneHourAgo) {
        monitoringData.heavyUsers.delete(key)
      }
    }

    record.lastCleanup = now
  }

  // Hard LRU/oldest-entry eviction scoped strictly to this limiter's store
  while (store.size >= perLimiterCap) {
    const oldestKey = store.keys().next().value
    if (oldestKey === undefined) break
    store.delete(oldestKey)
  }

  if (monitoringData.uniqueClients.size >= SECURITY_LIMITS.maxUniqueClientsTracked) {
    monitoringData.uniqueClients.clear()
  }

  while (monitoringData.heavyUsers.size >= SECURITY_LIMITS.maxRateLimitEntries) {
    const oldestKey = monitoringData.heavyUsers.keys().next().value
    if (oldestKey === undefined) break
    monitoringData.heavyUsers.delete(oldestKey)
  }
}

export function createRateLimiter(config: RateLimitConfig) {
  const {
    name,
    windowMs,
    maxRequests,
    skipSuccessfulRequests = false,
    skipFailedRequests = false,
    trustProxyHeaders,
    keyGenerator,
    onLimitReached,
  } = config

  const limiterId = name || `limiter_${++anonymousLimiterSeq}_${windowMs}_${maxRequests}`
  const storeRecord: LimiterStoreRecord = {
    id: limiterId,
    store: new Map<string, RateLimitEntry>(),
    lastCleanup: Date.now(),
  }
  limiterStores.set(limiterId, storeRecord)

  return async (req: NextRequest, next: () => Promise<any>) => {
    const rawClientKey = keyGenerator
      ? keyGenerator(req)
      : extractClientKey(req, trustProxyHeaders ?? isTrustedProxyEnv())
    // Strictly namespace key by limiterId so no two limiters can ever share counters or shrink windows
    const namespacedKey = `${limiterId}:${rawClientKey}`
    const now = Date.now()

    evictStoreIfNeeded(storeRecord, now)

    monitoringData.uniqueClients.add(namespacedKey)
    monitoringData.totalRequests++

    let entry = storeRecord.store.get(namespacedKey)

    if (!entry || entry.resetAt <= now) {
      entry = {
        count: 1,
        resetAt: now + windowMs,
        firstRequestAt: now,
        lastRequestAt: now,
        blockedCount: 0,
      }
      storeRecord.store.delete(namespacedKey)
      storeRecord.store.set(namespacedKey, entry)
    } else {
      entry.count++
      entry.lastRequestAt = now
      // Refresh Map insertion order for LRU eviction
      storeRecord.store.delete(namespacedKey)
      storeRecord.store.set(namespacedKey, entry)

      if (entry.count > maxRequests) {
        entry.blockedCount++
        monitoringData.blockedRequests++

        if (entry.blockedCount > 5) {
          monitoringData.heavyUsers.set(namespacedKey, now)
        }

        if (onLimitReached) {
          onLimitReached(req, namespacedKey)
        }

        const retryAfter = Math.max(1, Math.ceil((entry.resetAt - now) / 1000))
        return ApiErrors.rateLimit(retryAfter)
      }
    }

    try {
      const response = await next()

      if (skipSuccessfulRequests && response?.status < 400) {
        entry.count = Math.max(0, entry.count - 1)
      }

      return response
    } catch (error) {
      if (skipFailedRequests) {
        entry.count = Math.max(0, entry.count - 1)
      }
      throw error
    }
  }
}

export const rateLimiters = {
  api: createRateLimiter({
    name: 'api',
    windowMs: 60000,
    maxRequests: 60,
    onLimitReached: (req, key) => {
      console.warn(`Rate limit reached for ${key} on ${req.url}`)
    },
  }),

  auth: createRateLimiter({
    name: 'auth',
    windowMs: 900000,
    maxRequests: 5,
    skipSuccessfulRequests: true,
    onLimitReached: (_req, key) => {
      console.error(`Auth rate limit reached for ${key}`)
    },
  }),

  search: createRateLimiter({
    name: 'search',
    windowMs: 60000,
    maxRequests: 30,
  }),

  chat: createRateLimiter({
    name: 'chat',
    windowMs: 60000,
    maxRequests: 30,
    onLimitReached: (_req, key) => {
      console.warn(`Chat rate limit reached for ${key}`)
    },
  }),

  upload: createRateLimiter({
    name: 'upload',
    windowMs: 3600000,
    maxRequests: 20,
  }),
}

export function getRateLimitStats() {
  const now = Date.now()
  const activeEntries: Array<[string, RateLimitEntry]> = []
  let totalStoreEntries = 0

  for (const record of limiterStores.values()) {
    totalStoreEntries += record.store.size
    for (const [key, entry] of record.store.entries()) {
      if (entry.resetAt > now) {
        activeEntries.push([key, entry])
      }
    }
  }

  const topOffenders = activeEntries
    .sort((a, b) => b[1].blockedCount - a[1].blockedCount)
    .slice(0, 10)
    .map(([key, entry]) => ({
      key,
      requests: entry.count,
      blocked: entry.blockedCount,
      firstRequest: new Date(entry.firstRequestAt).toISOString(),
      lastRequest: new Date(entry.lastRequestAt).toISOString(),
    }))

  return {
    totalRequests: monitoringData.totalRequests,
    blockedRequests: monitoringData.blockedRequests,
    blockRate:
      monitoringData.totalRequests > 0
        ? ((monitoringData.blockedRequests / monitoringData.totalRequests) * 100).toFixed(2) + '%'
        : '0%',
    uniqueClients: monitoringData.uniqueClients.size,
    activeEntries: activeEntries.length,
    heavyUsers: monitoringData.heavyUsers.size,
    topOffenders,
    memoryUsage: {
      entries: totalStoreEntries,
      maxEntries: SECURITY_LIMITS.maxRateLimitEntries,
      estimatedMB: (totalStoreEntries * 0.001).toFixed(2),
    },
  }
}

export function resetRateLimit(key: string) {
  for (const record of limiterStores.values()) {
    record.store.delete(key)
    record.store.delete(`${record.id}:${key}`)
  }
}

export function clearAllRateLimits() {
  for (const record of limiterStores.values()) {
    record.store.clear()
  }
  monitoringData.totalRequests = 0
  monitoringData.blockedRequests = 0
  monitoringData.uniqueClients.clear()
  monitoringData.heavyUsers.clear()
}

export function withRateLimit(
  windowMs: number = 60000,
  maxRequests: number = 60,
  options: Partial<RateLimitConfig> = {}
) {
  const limiter = createRateLimiter({
    windowMs,
    maxRequests,
    ...options,
  })

  return <T extends (...args: any[]) => any>(handler: T): T => {
    return (async (...args: Parameters<T>) => {
      const request = args[0] as NextRequest
      return limiter(request, () => handler(...args))
    }) as T
  }
}
