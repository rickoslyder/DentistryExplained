import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { createServerSupabaseClient, getCurrentUserProfile } from '@/lib/supabase-auth'
import { ApiErrors, getRequestId } from './api-errors'
import { UserProfile } from '@/types/user'
import { validateCSRF } from '@/lib/csrf'
import {
  buildCorsHeaders,
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedBytes,
} from '@/lib/primitives/api-boundary'
import { canRolePerform, normalizeRole } from '@/lib/state/rbac'
import type { AdminAction, CanonicalRole } from '@/lib/state/rbac'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'
export { withAudit } from './api-middleware/audit'

export type ApiHandler<T = any> = (
  request: NextRequest,
  context: ApiContext & { params?: Promise<any> }
) => Promise<NextResponse<any>>

export interface ApiContext {
  userId: string
  userProfile: UserProfile
  role: CanonicalRole
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>
  requestId: string
}

function applySafeCorsHeaders(response: NextResponse, request: NextRequest, allowedOrigins?: string[]) {
  const cors = buildCorsHeaders(request, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedOrigins)
  for (const [k, v] of Object.entries(cors)) {
    if (!response.headers.has(k)) {
      response.headers.set(k, v)
    }
  }
  return response
}

export function withAuth<T = any>(
  handler: ApiHandler<T>,
  options?: {
    requireProfile?: boolean
    requireRole?: 'admin' | 'professional' | 'editor' | 'moderator'
    requireAction?: AdminAction
  }
): (request: NextRequest, routeContext?: any) => Promise<NextResponse> {
  return async (request: NextRequest, routeContext?: any) => {
    if (request.method === 'OPTIONS') {
      return handleCorsPreflight(request)
    }

    const requestId = getRequestId(request)

    try {
      const { userId } = await auth()
      if (!userId) {
        return ApiErrors.unauthorized('Unauthorized', requestId)
      }

      let userProfile: UserProfile | null = null
      let canonicalRole: CanonicalRole = 'patient'

      if (options?.requireProfile !== false || options?.requireRole || options?.requireAction) {
        userProfile = await getCurrentUserProfile()
        if (!userProfile) {
          return ApiErrors.forbidden('User profile not found', requestId)
        }

        canonicalRole = normalizeRole(userProfile.role, userProfile.user_type)

        if (options?.requireAction && !canRolePerform(canonicalRole, options.requireAction)) {
          return ApiErrors.forbidden('Insufficient permissions', requestId)
        }

        if (options?.requireRole) {
          if (options.requireRole === 'admin' && canonicalRole !== 'admin') {
            return ApiErrors.forbidden('Admin access required', requestId)
          }
          if (options.requireRole === 'editor' && canonicalRole !== 'admin' && canonicalRole !== 'editor') {
            return ApiErrors.forbidden('Editor access required', requestId)
          }
          if (options.requireRole === 'moderator' && canonicalRole !== 'admin' && canonicalRole !== 'moderator') {
            return ApiErrors.forbidden('Moderator access required', requestId)
          }
          if (
            options.requireRole === 'professional' &&
            canonicalRole !== 'professional' &&
            canonicalRole !== 'admin' &&
            userProfile.user_type !== 'professional'
          ) {
            return ApiErrors.forbidden('Professional access required', requestId)
          }
        }
      }

      const context: ApiContext & { params?: Promise<any> } = {
        userId,
        userProfile: userProfile!,
        role: canonicalRole,
        supabase: await createServerSupabaseClient(),
        requestId,
        ...(routeContext || {}),
      }

      const response = await handler(request, context)
      return applySafeCorsHeaders(response, request)
    } catch (error) {
      return handleBoundaryError(error, 'withAuth', requestId)
    }
  }
}

export function withOptionalAuth<T = any>(
  handler: (
    request: NextRequest,
    context: Partial<ApiContext>
  ) => Promise<NextResponse<T>>
): (request: NextRequest) => Promise<NextResponse> {
  return async (request: NextRequest) => {
    if (request.method === 'OPTIONS') {
      return handleCorsPreflight(request)
    }

    const requestId = getRequestId(request)

    try {
      const { userId } = await auth()
      const context: Partial<ApiContext> = {
        supabase: await createServerSupabaseClient(),
        requestId,
      }

      if (userId) {
        context.userId = userId
        const userProfile = await getCurrentUserProfile()
        if (userProfile) {
          context.userProfile = userProfile
          context.role = normalizeRole(userProfile.role, userProfile.user_type)
        }
      }

      const response = await handler(request, context)
      return applySafeCorsHeaders(response, request)
    } catch (error) {
      return handleBoundaryError(error, 'withOptionalAuth', requestId)
    }
  }
}

export { withRateLimit, rateLimiters, getRateLimitStats } from './rate-limiter'

/**
 * Streaming request body byte limit middleware.
 * Reads a cloned request stream via request.body.getReader() to enforce hard byte caps
 * even for chunked transfer encoding without Content-Length headers.
 */
export function withBodyLimit(maxSizeBytes: number = SECURITY_LIMITS.jsonDefaultBytes) {
  return <T extends (...args: any[]) => any>(handler: T): T => {
    return (async (...args: Parameters<T>) => {
      const request = args[0] as NextRequest
      const requestId = getRequestId(request)

      if (request.method !== 'GET' && request.method !== 'HEAD' && request.method !== 'OPTIONS') {
        try {
          await readBoundedBytes(request.clone(), maxSizeBytes)
        } catch (error) {
          return handleBoundaryError(error, 'withBodyLimit', requestId)
        }
      }

      return handler(...args)
    }) as T
  }
}

export function withCORS(
  allowedOrigins?: string[],
  allowedMethods: string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
) {
  // Never honor wildcard '*' for credentialed API routes
  const safeOrigins =
    allowedOrigins && !allowedOrigins.includes('*') ? allowedOrigins : undefined

  return <T extends (...args: any[]) => any>(handler: T): T => {
    return (async (...args: Parameters<T>) => {
      const request = args[0] as NextRequest

      if (request.method === 'OPTIONS') {
        return new NextResponse(null, {
          status: 204,
          headers: buildCorsHeaders(request, allowedMethods, safeOrigins),
        })
      }

      const response = await handler(...args)
      return applySafeCorsHeaders(response, request, safeOrigins)
    }) as T
  }
}

export function withCSRF<T extends (...args: any[]) => any>(handler: T): T {
  return (async (...args: Parameters<T>) => {
    const request = args[0] as NextRequest

    if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) {
      return handler(...args)
    }

    const requestId = getRequestId(request)
    const validation = await validateCSRF(request)

    if (!validation.valid) {
      return ApiErrors.forbidden(
        validation.error || 'CSRF validation failed',
        requestId
      )
    }

    return handler(...args)
  }) as T
}

export function compose(
  ...middleware: Array<(handler: any) => any>
): (
  handler: (
    request: NextRequest,
    context: ApiContext & { params?: Promise<any> }
  ) => Promise<NextResponse>
) => (request: NextRequest, routeContext?: any) => Promise<NextResponse> {
  return (handler) => {
    return middleware.reduceRight((acc, fn) => fn(acc), handler as any)
  }
}
