import { NextRequest, NextResponse } from 'next/server'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { withRateLimit, compose } from '@/lib/api-middleware'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

const getContentStatusHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('read_dashboard', requestId)
    if (!guard.ok) return guard.response

    const { data: articles, error } = await guard.supabase
      .from('articles')
      .select('status')

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'get_content_status', requestId)
    }

    const statusCounts: Record<string, number> = {
      published: 0,
      draft: 0,
      in_review: 0,
      scheduled: 0,
      archived: 0,
    }

    articles?.forEach((article) => {
      if (Object.prototype.hasOwnProperty.call(statusCounts, article.status)) {
        statusCounts[article.status]++
      }
    })

    const { data: scheduledArticles } = await guard.supabase
      .from('scheduled_articles')
      .select('id')
      .eq('status', 'pending')

    if (scheduledArticles && scheduledArticles.length > 0) {
      statusCounts.scheduled = scheduledArticles.length
    }

    const total = Object.values(statusCounts).reduce((sum, count) => sum + count, 0)

    return NextResponse.json({
      statusCounts,
      total,
    })
  } catch (error) {
    return handleBoundaryError(error, 'get_content_status', requestId)
  }
})

export const GET = getContentStatusHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
