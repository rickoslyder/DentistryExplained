import { NextRequest } from 'next/server'
import { ApiErrors } from './api-errors'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'

interface RateLimitConfig {
  windowMs: number
  maxRequests: number
  skipSuccessfulRequests?: boolean
  skipFailedRequests?: boolean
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

// Bounded in-memory store for rate limit entries (LRU/expiry evicted)
const rateLimitStore = new Map<string, RateLimitEntry>()

const monitoringData = {
  totalRequests: 0,
  blockedRequests: 0,
  uniqueClients: new Set<string>(),
  heavyUsers: new Map<string, number>(),
  lastCleanup: Date.now(),
}

/**
 * Extracts a bounded, normalized client key (prefers Cloudflare/proxy real IP,
 * taking the first valid IP token from x-forwarded-for and capping length).
 */
const defaultKeyGenerator = (req: NextRequest): string => {
  const cfIp = req.headers.get('cf-connecting-ip')?.trim()
  if (cfIp && cfIp.length <= 64) return cfIp

  const realIp = req.headers.get('x-real-ip')?.trim()
  if (realIp && realIp.length <= 64) return realIp

  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first && first.length <= 64) return first
  }

  return 'anonymous'
}

function evictIfNeeded(now: number) {
  // Always clean expired entries when store approaches capacity
  if (
    rateLimitStore.size >= SECURITY_LIMITS.maxRateLimitEntries ||
    now - monitoringData.lastCleanup >= 300_000
  ) {
    for (const [key, entry] of rateLimitStore.entries()) {
      if (entry.resetAt <= now) {
        rateLimitStore.delete(key)
      }
    }

    const oneHourAgo = now - 3_600_000
    for (const [key, timestamp] of monitoringData.heavyUsers.entries()) {
      if (timestamp < oneHourAgo) {
        monitoringData.heavyUsers.delete(key)
      }
    }

    monitoringData.lastCleanup = now
  }

  // Hard FIFO/oldest-entry eviction if still at cap under spoofed-IP flood
  while (rateLimitStore.size >= SECURITY_LIMITS.maxRateLimitEntries) {
    const oldestKey = rateLimitStore.keys().next().value
    if (oldestKey === undefined) break
    rateLimitStore.delete(oldestKey)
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
    windowMs,
    maxRequests,
    skipSuccessfulRequests = false,
    skipFailedRequests = false,
    keyGenerator = defaultKeyGenerator,
    onLimitReached,
  } = config

  return async (req: NextRequest, next: () => Promise<any>) => {
    const key = keyGenerator(req)
    const now = Date.now()

    evictIfNeeded(now)

    monitoringData.uniqueClients.add(key)
    monitoringData.totalRequests++

    let entry = rateLimitStore.get(key)

    if (!entry || entry.resetAt <= now) {
      entry = {
        count: 1,
        resetAt: now + windowMs,
        firstRequestAt: now,
        lastRequestAt: now,
        blockedCount: 0,
      }
      rateLimitStore.delete(key)
      rateLimitStore.set(key, entry)
    } else {
      entry.count++
      entry.lastRequestAt = now
      // Refresh Map insertion order for LRU eviction
      rateLimitStore.delete(key)
      rateLimitStore.set(key, entry)

      if (entry.count > maxRequests) {
        entry.blockedCount++
        monitoringData.blockedRequests++

        if (entry.blockedCount > 5) {
          monitoringData.heavyUsers.set(key, now)
        }

        if (onLimitReached) {
          onLimitReached(req, key)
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
    windowMs: 60000,
    maxRequests: 60,
    onLimitReached: (req, key) => {
      console.warn(`Rate limit reached for ${key} on ${req.url}`)
    },
  }),

  auth: createRateLimiter({
    windowMs: 900000,
    maxRequests: 5,
    skipSuccessfulRequests: true,
    onLimitReached: (_req, key) => {
      console.error(`Auth rate limit reached for ${key}`)
    },
  }),

  search: createRateLimiter({
    windowMs: 60000,
    maxRequests: 30,
  }),

  chat: createRateLimiter({
    windowMs: 60000,
    maxRequests: 30,
    onLimitReached: (_req, key) => {
      console.warn(`Chat rate limit reached for ${key}`)
    },
  }),

  upload: createRateLimiter({
    windowMs: 3600000,
    maxRequests: 20,
  }),
}

export function getRateLimitStats() {
  const now = Date.now()
  const activeEntries = Array.from(rateLimitStore.entries()).filter(
    ([, entry]) => entry.resetAt > now
  )

  const topOffenders = Array.from(activeEntries)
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
      entries: rateLimitStore.size,
      maxEntries: SECURITY_LIMITS.maxRateLimitEntries,
      estimatedMB: (rateLimitStore.size * 0.001).toFixed(2),
    },
  }
}

export function resetRateLimit(key: string) {
  rateLimitStore.delete(key)
}

export function clearAllRateLimits() {
  rateLimitStore.clear()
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
