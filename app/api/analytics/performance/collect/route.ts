import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServerSupabaseClient } from '@/lib/supabase-auth'
import { readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { rateLimiters } from '@/lib/rate-limiter'

const collectSchema = z.object({
  metrics: z
    .array(
      z.object({
        type: z.string().min(1).max(64),
        url: z.string().max(1024).optional(),
        data: z.record(z.unknown()).optional(),
      })
    )
    .min(1)
    .max(100),
})

export async function POST(request: NextRequest) {
  return rateLimiters.api(request, async () => {
    try {
      const body = await readBoundedJson(request, 64 * 1024)
      const { metrics } = collectSchema.parse(body)

      const supabase = await createServerSupabaseClient()

      const aggregated: Record<string, Array<Record<string, unknown>>> = Object.create(null)
      for (const metric of metrics) {
        if (!Object.prototype.hasOwnProperty.call(aggregated, metric.type)) {
          aggregated[metric.type] = []
        }
        if (metric.data) {
          aggregated[metric.type].push(metric.data)
        }
      }

      const { error } = await supabase.from('performance_metrics').insert({
        timestamp: new Date().toISOString(),
        url: metrics[0]?.url || null,
        metrics_summary: {
          lcp: aggregated.lcp?.[0]?.value ?? null,
          fid: aggregated.fid?.[0]?.value ?? null,
          cls: aggregated.cls?.[0]?.value ?? null,
          ttfb: aggregated.navigation?.[0]?.ttfb ?? null,
          page_load_time: aggregated.navigation?.[0]?.pageLoadTime ?? null,
          resource_count: aggregated.resource?.length || 0,
          long_tasks: aggregated.long_task?.length || 0,
        },
        raw_metrics: metrics,
      })

      if (error) {
        console.error('Error storing performance metrics:', error.message)
      }

      return NextResponse.json({ success: true })
    } catch (error) {
      return handleBoundaryError(error, 'analytics-performance-collect')
    }
  })
}
