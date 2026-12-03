import { NextRequest, NextResponse } from 'next/server'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { withRateLimit, compose } from '@/lib/api-middleware'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

const getActivityHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('read_dashboard', requestId)
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '10', 10) || 10))

    const { data: logs, error, count } = await guard.supabase
      .from('activity_logs')
      .select(
        `
        *,
        profiles!activity_logs_user_id_fkey (
          first_name,
          last_name,
          email,
          avatar_url
        )
      `,
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .limit(limit)

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'get_recent_activity', requestId)
    }

    return NextResponse.json({
      logs: logs || [],
      totalCount: count || 0,
    })
  } catch (error) {
    return handleBoundaryError(error, 'get_recent_activity', requestId)
  }
})

export const GET = getActivityHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
