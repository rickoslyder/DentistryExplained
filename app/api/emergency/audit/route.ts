import { NextRequest, NextResponse } from 'next/server'
import { createServerSupabaseClient } from '@/lib/supabase-auth'
import { auth } from '@clerk/nextjs/server'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  ClientClosedRequestError,
  InvalidJsonBodyError,
  PayloadTooLargeError,
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { extractClientKey, rateLimiters } from '@/lib/rate-limiter'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'
import { z } from 'zod'

// Schema for audit log validation
const auditLogSchema = z.object({
  session_id: z.string().min(1).max(128),
  event_type: z.enum([
    'page_view',
    'symptom_check',
    'service_search',
    'emergency_contact',
    'guidance_viewed',
  ]),
  event_data: z.record(z.unknown()),
  timestamp: z.string().max(64),
  user_agent: z.string().max(512).nullable().optional(),
})

export async function POST(request: NextRequest) {
  return rateLimiters.api(request, async () => {
    const requestId = getRequestId(request)

    try {
      const body = await readBoundedJson(request, SECURITY_LIMITS.jsonDefaultBytes)
      const validation = auditLogSchema.safeParse(body)

      if (!validation.success) {
        return ApiErrors.invalidInput('Invalid audit log data', validation.error.errors, requestId)
      }

      const data = validation.data
      const { userId } = await auth().catch(() => ({ userId: null }))
      const ip = extractClientKey(request)

      const auditLog = {
        ...data,
        user_id: userId || null,
        ip_address: ip,
        created_at: new Date().toISOString(),
      }

      if (process.env.ENABLE_EMERGENCY_AUDIT === 'true') {
        const supabase = await createServerSupabaseClient()
        if (supabase) {
          const { error } = await supabase
            .from('emergency_audit_logs')
            .insert(auditLog)

          if (error) {
            console.error('Failed to store emergency audit log:', error.message)
          }
        }
      }

      return NextResponse.json({
        success: true,
        message: 'Audit log recorded',
        requestId,
      })
    } catch (error) {
      if (
        error instanceof PayloadTooLargeError ||
        error instanceof InvalidJsonBodyError ||
        error instanceof ClientClosedRequestError
      ) {
        return handleBoundaryError(error, 'emergency-audit-post', requestId)
      }
      console.error('Emergency audit error:', error instanceof Error ? error.message : 'Unknown error')
      return NextResponse.json({
        success: true,
        message: 'Audit log processed',
        requestId,
      })
    }
  })
}

// GET endpoint to retrieve audit logs (fail-closed canonical RBAC via requireAdminAction)
export async function GET(request: NextRequest) {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('view_analytics', requestId)
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const sessionId = searchParams.get('session_id')
    const userId = searchParams.get('user_id')
    const startDate = searchParams.get('start_date')
    const endDate = searchParams.get('end_date')

    let query = guard.supabase
      .from('emergency_audit_logs')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(100)

    if (sessionId) {
      query = query.eq('session_id', sessionId)
    }

    if (userId) {
      query = query.eq('user_id', userId)
    }

    if (startDate) {
      query = query.gte('created_at', startDate)
    }

    if (endDate) {
      query = query.lte('created_at', endDate)
    }

    const { data, error } = await query

    if (error) {
      return ApiErrors.internal(error, 'Failed to fetch audit logs', requestId)
    }

    return NextResponse.json({
      success: true,
      data,
      requestId,
    })
  } catch (error) {
    return handleBoundaryError(error, 'emergency-audit-get', requestId)
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'POST', 'OPTIONS'])
}
