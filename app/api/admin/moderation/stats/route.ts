import { NextRequest, NextResponse } from 'next/server'
import { ModerationAggregator, ReviewQueue } from '@/lib/moderation'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('moderate_comments')
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const timeframe = searchParams.get('timeframe') || 'day'

    const queueStats = await ReviewQueue.getQueueStats()
    const moderationStats = await ModerationAggregator.getStats(timeframe as any)

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    const { data: todayStats } = await guard.supabase
      .from('moderation_logs')
      .select('action')
      .gte('created_at', today.toISOString())

    const approvedToday = todayStats?.filter((log) => log.action === 'approve').length || 0
    const rejectedToday = todayStats?.filter((log) => log.action === 'reject').length || 0

    const { data: hourlyData } = await guard.supabase
      .from('moderation_logs')
      .select('created_at')
      .gte('created_at', today.toISOString())

    const hourlyActivity = Array.from({ length: 24 }, (_, hour) => ({
      hour,
      count: 0,
    }))

    hourlyData?.forEach((log) => {
      const hour = new Date(log.created_at).getHours()
      if (hourlyActivity[hour]) {
        hourlyActivity[hour].count++
      }
    })

    const daysAgo = timeframe === 'week' ? 7 : timeframe === 'month' ? 30 : 1
    const startDate = new Date()
    startDate.setDate(startDate.getDate() - daysAgo)
    startDate.setHours(0, 0, 0, 0)

    const { data: dailyData } = await guard.supabase
      .from('moderation_logs')
      .select('created_at, action')
      .gte('created_at', startDate.toISOString())

    const dailyTrends: Record<string, { date: string; total: number; rejected: number }> = {}

    dailyData?.forEach((log) => {
      const date = new Date(log.created_at).toISOString().split('T')[0]
      if (!dailyTrends[date]) {
        dailyTrends[date] = { date, total: 0, rejected: 0 }
      }
      dailyTrends[date].total++
      if (log.action === 'reject') {
        dailyTrends[date].rejected++
      }
    })

    const trends = {
      hourly: timeframe === 'day' ? hourlyActivity : undefined,
      daily:
        timeframe !== 'day'
          ? Object.values(dailyTrends).sort((a, b) => a.date.localeCompare(b.date))
          : undefined,
    }

    return NextResponse.json({
      ...queueStats,
      ...moderationStats,
      approvedToday,
      rejectedToday,
      trends,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-moderation-stats')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
