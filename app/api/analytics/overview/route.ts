import { NextRequest, NextResponse } from 'next/server'
import { subDays, startOfDay, endOfDay } from 'date-fns'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError } from '@/lib/primitives/api-boundary'
import { GET as getRevenue } from '@/app/api/analytics/revenue/route'
import { GET as getFunnel } from '@/app/api/analytics/funnel/route'
import { GET as getContentPerformance } from '@/app/api/analytics/content-performance/route'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('view_analytics')
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const days = Math.min(365, Math.max(1, parseInt(searchParams.get('days') || '7', 10) || 7))

    const supabase = guard.supabase
    const startDate = startOfDay(subDays(new Date(), days - 1))
    const endDate = endOfDay(new Date())

    // Invoke sibling handlers directly in-process (no outbound HTTP / Host-header SSRF)
    const revenueReq = new NextRequest(`http://localhost/api/analytics/revenue?days=${days}`, {
      headers: request.headers,
    })
    const funnelReq = new NextRequest(`http://localhost/api/analytics/funnel?days=${days}`, {
      headers: request.headers,
    })
    const contentReq = new NextRequest(`http://localhost/api/analytics/content-performance?days=${days}&limit=10`, {
      headers: request.headers,
    })

    const [revenueResponse, funnelResponse, contentResponse] = await Promise.all([
      getRevenue(revenueReq),
      getFunnel(funnelReq),
      getContentPerformance(contentReq),
    ])

    if (!revenueResponse.ok || !funnelResponse.ok || !contentResponse.ok) {
      return NextResponse.json({ error: 'Failed to aggregate analytics data' }, { status: 500 })
    }

    const [revenueMetrics, funnelData, contentPerformance] = await Promise.all([
      revenueResponse.json(),
      funnelResponse.json(),
      contentResponse.json(),
    ])

    const [
      { count: totalArticles },
      { count: totalUsers },
      { count: totalSessions },
      { count: totalViews },
    ] = await Promise.all([
      supabase.from('articles').select('*', { count: 'exact', head: true }).eq('status', 'published'),
      supabase.from('profiles').select('*', { count: 'exact', head: true }),
      supabase.from('chat_sessions').select('*', { count: 'exact', head: true }),
      supabase
        .from('article_views')
        .select('*', { count: 'exact', head: true })
        .gte('viewed_at', startDate.toISOString())
        .lte('viewed_at', endDate.toISOString()),
    ])

    return NextResponse.json({
      revenueMetrics,
      funnelData,
      contentPerformance,
      basicData: {
        overview: {
          totalArticles: totalArticles || 0,
          totalUsers: totalUsers || 0,
          totalSessions: totalSessions || 0,
          totalViews: totalViews || 0,
        },
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'analytics-overview')
  }
}
