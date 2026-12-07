import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(_request: NextRequest) {
  try {
    const guard = await requireAdminAction('read_dashboard')
    if (!guard.ok) return guard.response

    const { data: stats, error } = await guard.supabase
      .rpc('get_dashboard_stats')
      .single()

    if (error || !stats) {
      return fetchStatsManually(guard.supabase)
    }

    const s = stats as any
    const previousWeekUsers = s.users.total_users - s.users.new_users_7d
    const userGrowth =
      previousWeekUsers > 0
        ? ((s.users.new_users_7d / previousWeekUsers) * 100).toFixed(1)
        : '0'

    const previousWeekArticles = s.articles.total_articles - s.articles.new_articles_7d
    const articleGrowth =
      previousWeekArticles > 0
        ? ((s.articles.new_articles_7d / previousWeekArticles) * 100).toFixed(1)
        : '0'

    return NextResponse.json({
      totalUsers: s.users.total_users,
      totalArticles: s.articles.total_articles,
      publishedArticles: s.articles.published_articles,
      totalSessions: s.chat.total_sessions,
      totalMessages: s.chat.total_messages,
      activeUsers24h: s.views.unique_viewers_24h,
      pageViews24h: s.views.views_24h,
      userGrowth,
      articleGrowth,
      timestamp: s.timestamp,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-dashboard-stats')
  }
}

async function fetchStatsManually(supabase: any) {
  try {
    const [userStats, articleStats, chatStats, viewStats] = await Promise.all([
      supabase.from('profiles').select('*', { count: 'exact', head: true }),
      supabase.from('articles').select('status', { count: 'exact' }).eq('status', 'published'),
      supabase.from('chat_sessions').select('*', { count: 'exact', head: true }),
      supabase
        .from('article_views')
        .select('user_id', { count: 'exact' })
        .gte('viewed_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()),
    ])

    return NextResponse.json({
      totalUsers: userStats.count || 0,
      totalArticles: articleStats.data?.length || 0,
      publishedArticles: articleStats.count || 0,
      totalSessions: chatStats.count || 0,
      totalMessages: 0,
      activeUsers24h: viewStats.data ? new Set(viewStats.data.map((v: any) => v.user_id)).size : 0,
      pageViews24h: viewStats.count || 0,
      userGrowth: '0',
      articleGrowth: '0',
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-dashboard-stats-fallback')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
