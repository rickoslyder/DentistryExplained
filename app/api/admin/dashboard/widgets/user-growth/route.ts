import { NextRequest, NextResponse } from 'next/server'
import { format, subDays } from 'date-fns'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('read_dashboard')
    if (!guard.ok) return guard.response

    const timeframe = request.nextUrl.searchParams.get('timeframe') || 'daily'

    if (timeframe === 'daily') {
      const { data: growthData, error } = await guard.supabase
        .rpc('get_user_growth_stats', { days: 30 })
        .single()

      if (error || !growthData) {
        return fetchGrowthManually(guard.supabase, timeframe)
      }

      const g = growthData as any
      const chartData = (g.daily || []).map((day: any) => ({
        date: format(new Date(day.date), 'MMM d'),
        fullDate: day.date,
        patients: day.patients,
        professionals: day.professionals,
        total: day.total,
      }))

      return NextResponse.json({
        chartData,
        summary: {
          totalUsers: g.summary.total_users,
          totalPatients: g.summary.total_patients,
          totalProfessionals: g.summary.total_professionals,
          avgDailyGrowth: g.summary.avg_daily_patients + g.summary.avg_daily_professionals,
          patientPercentage:
            g.summary.total_users > 0
              ? ((g.summary.total_patients / g.summary.total_users) * 100).toFixed(1)
              : '0',
          professionalPercentage:
            g.summary.total_users > 0
              ? ((g.summary.total_professionals / g.summary.total_users) * 100).toFixed(1)
              : '0',
        },
      })
    }

    if (timeframe === 'weekly' || timeframe === 'monthly') {
      const interval = timeframe === 'weekly' ? '7 days' : '1 month'
      const periods = 12

      const { data: aggregatedData, error } = await guard.supabase.rpc('get_user_growth_by_period', {
        period_interval: interval,
        num_periods: periods,
      })

      if (error || !aggregatedData) {
        return fetchGrowthManually(guard.supabase, timeframe)
      }

      const rows = aggregatedData as any[]
      const chartData = rows.map((period: any) => ({
        date:
          timeframe === 'weekly'
            ? `Week of ${format(new Date(period.period_start), 'MMM d')}`
            : format(new Date(period.period_start), 'MMM yyyy'),
        fullDate: period.period_start,
        patients: period.patients,
        professionals: period.professionals,
        total: period.total,
      }))

      const totalUsers = rows.reduce((sum: number, p: any) => sum + p.total, 0)
      const totalPatients = rows.reduce((sum: number, p: any) => sum + p.patients, 0)
      const totalProfessionals = rows.reduce((sum: number, p: any) => sum + p.professionals, 0)

      return NextResponse.json({
        chartData,
        summary: {
          totalUsers,
          totalPatients,
          totalProfessionals,
          avgGrowth: totalUsers / periods,
          patientPercentage: totalUsers > 0 ? ((totalPatients / totalUsers) * 100).toFixed(1) : '0',
          professionalPercentage:
            totalUsers > 0 ? ((totalProfessionals / totalUsers) * 100).toFixed(1) : '0',
        },
      })
    }

    return NextResponse.json({ error: 'Invalid timeframe' }, { status: 400 })
  } catch (error) {
    return handleBoundaryError(error, 'admin-user-growth')
  }
}

async function fetchGrowthManually(supabase: any, timeframe: string) {
  const chartData: Array<{
    date: string
    fullDate: string
    patients: number
    professionals: number
    total: number
  }> = []
  const periods = timeframe === 'daily' ? 30 : 12

  if (timeframe === 'daily') {
    for (let i = periods - 1; i >= 0; i--) {
      const baseDate = subDays(new Date(), i)
      const startOfDay = new Date(baseDate)
      startOfDay.setHours(0, 0, 0, 0)
      const endOfDay = new Date(baseDate)
      endOfDay.setHours(23, 59, 59, 999)

      const { data } = await supabase
        .from('profiles')
        .select('user_type')
        .gte('created_at', startOfDay.toISOString())
        .lt('created_at', endOfDay.toISOString())

      const patients = (data || []).filter((u: any) => u.user_type === 'patient').length
      const professionals = (data || []).filter((u: any) => u.user_type === 'professional').length

      chartData.push({
        date: format(baseDate, 'MMM d'),
        fullDate: format(baseDate, 'yyyy-MM-dd'),
        patients,
        professionals,
        total: patients + professionals,
      })
    }
  }

  return NextResponse.json({
    chartData,
    summary: {
      totalUsers: chartData.reduce((sum, d) => sum + d.total, 0),
      totalPatients: chartData.reduce((sum, d) => sum + d.patients, 0),
      totalProfessionals: chartData.reduce((sum, d) => sum + d.professionals, 0),
      avgDailyGrowth: chartData.reduce((sum, d) => sum + d.total, 0) / periods,
      patientPercentage: '0',
      professionalPercentage: '0',
    },
  })
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
