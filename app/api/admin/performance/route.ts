import { NextRequest, NextResponse } from 'next/server'
import { getRequestId, mapDatabaseError } from '@/lib/api-errors'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  const requestId = getRequestId(request)
  try {
    const guard = await requireAdminAction('view_analytics', requestId)
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const timeRange = searchParams.get('range') || '1h'

    let hoursAgo = 1
    switch (timeRange) {
      case '1h':
        hoursAgo = 1
        break
      case '6h':
        hoursAgo = 6
        break
      case '24h':
        hoursAgo = 24
        break
      case '7d':
        hoursAgo = 168
        break
    }

    const startTime = new Date(Date.now() - hoursAgo * 60 * 60 * 1000).toISOString()

    const { data: logs, error } = await guard.supabase
      .from('activity_logs')
      .select('action, resource_type, metadata, created_at')
      .gte('created_at', startTime)
      .in('action', ['api_request', 'api_response'])
      .order('created_at', { ascending: false })

    if (error) {
      return mapDatabaseError(error, 'fetch_performance_metrics', requestId)
    }

    const endpointMetrics: Record<string, any> = Object.create(null)
    const timeSeriesData: Array<{ time: string; endpoint: string; response_time: number; status: number }> = []

    logs?.forEach((log: any) => {
      const endpoint = String(log.metadata?.endpoint || log.resource_type || 'unknown')
      const responseTime = Number(log.metadata?.response_time || 0)
      const method = String(log.metadata?.method || 'GET')
      const status = Number(log.metadata?.status || 200)

      if (!Object.prototype.hasOwnProperty.call(endpointMetrics, endpoint)) {
        endpointMetrics[endpoint] = {
          endpoint,
          method,
          response_times: [],
          request_count: 0,
          error_count: 0,
        }
      }

      endpointMetrics[endpoint].request_count++
      if (responseTime > 0) {
        endpointMetrics[endpoint].response_times.push(responseTime)
      }
      if (status >= 400) {
        endpointMetrics[endpoint].error_count++
      }

      timeSeriesData.push({
        time: log.created_at,
        endpoint,
        response_time: responseTime,
        status,
      })
    })

    const metrics = Object.values(endpointMetrics)
      .map((metric: any) => {
        const responseTimes: number[] = metric.response_times
        const avgResponseTime =
          responseTimes.length > 0
            ? responseTimes.reduce((a, b) => a + b, 0) / responseTimes.length
            : 0

        return {
          endpoint: metric.endpoint,
          method: metric.method,
          avg_response_time: Math.round(avgResponseTime),
          min_response_time: responseTimes.length > 0 ? Math.min(...responseTimes) : 0,
          max_response_time: responseTimes.length > 0 ? Math.max(...responseTimes) : 0,
          request_count: metric.request_count,
          error_count: metric.error_count,
          error_rate:
            metric.request_count > 0
              ? Math.round((metric.error_count / metric.request_count) * 10000) / 100
              : 0,
        }
      })
      .sort((a, b) => b.request_count - a.request_count)

    return NextResponse.json({
      metrics: metrics.slice(0, 10),
      timeSeries: timeSeriesData.slice(0, 100),
      timeRange,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-performance-metrics', requestId)
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
