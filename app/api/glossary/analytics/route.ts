import { NextRequest, NextResponse } from 'next/server'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export const dynamic = 'force-dynamic'

export async function GET(request: NextRequest) {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('view_analytics', requestId)
    if (!guard.ok) return guard.response

    // Get bounded time range from query params
    const searchParams = request.nextUrl.searchParams
    const rawDays = parseInt(searchParams.get('days') || '30', 10)
    const days = Number.isFinite(rawDays) ? Math.min(365, Math.max(1, rawDays)) : 30

    const startDate = new Date()
    startDate.setDate(startDate.getDate() - days)

    // Get most viewed terms
    const { data: mostViewed, error: viewError } = await guard.supabase
      .from('glossary_term_stats')
      .select('term, category, view_count, copy_count, youtube_count')
      .gt('view_count', 0)
      .order('view_count', { ascending: false })
      .limit(10)

    if (viewError) {
      return ApiErrors.databaseError(viewError)
    }

    // Get search trends (including not found searches)
    const { data: searches, error: searchError } = await guard.supabase
      .from('glossary_interactions')
      .select('metadata, created_at')
      .eq('interaction_type', 'search')
      .gte('created_at', startDate.toISOString())
      .order('created_at', { ascending: false })
      .limit(100)

    if (searchError) {
      return ApiErrors.databaseError(searchError)
    }

    // Process search data
    const searchTerms: Record<string, number> = {}
    const notFoundTerms: Record<string, number> = {}

    searches?.forEach((search) => {
      const term = search.metadata?.searched_term || ''
      const found = search.metadata?.found !== false

      if (found) {
        searchTerms[term] = (searchTerms[term] || 0) + 1
      } else {
        notFoundTerms[term] = (notFoundTerms[term] || 0) + 1
      }
    })

    const topSearches = Object.entries(searchTerms)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([term, count]) => ({ term, count }))

    const topNotFound = Object.entries(notFoundTerms)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([term, count]) => ({ term, count }))

    const { data: categoryStats, error: catError } = await guard.supabase
      .from('glossary_term_stats')
      .select('category, view_count')

    if (catError) {
      console.error('Category stats error:', catError.message)
    }

    return NextResponse.json({
      timeRange: { days, startDate: startDate.toISOString() },
      mostViewed,
      topSearches,
      topNotFound,
      categoryStats,
      userStats: null,
      isAdmin: true,
    })
  } catch (error) {
    return handleBoundaryError(error, 'glossary-analytics', requestId)
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
