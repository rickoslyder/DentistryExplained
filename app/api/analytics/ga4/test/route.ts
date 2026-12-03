import { NextResponse } from 'next/server'
import { createGA4Client } from '@/lib/ga4-api'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError } from '@/lib/primitives/api-boundary'

export async function GET() {
  try {
    const guard = await requireAdminAction('view_analytics')
    if (!guard.ok) return guard.response

    if (!process.env.GA4_PROPERTY_ID) {
      return NextResponse.json({
        configured: false,
        message: 'GA4_PROPERTY_ID environment variable not set',
      })
    }

    const ga4Client = createGA4Client()
    if (!ga4Client) {
      return NextResponse.json({
        configured: false,
        message: 'Failed to create GA4 client',
      })
    }

    const realtimeData = await ga4Client.getRealtimeData()

    return NextResponse.json({
      configured: true,
      hasServiceAccount: !!process.env.GA4_SERVICE_ACCOUNT_KEY,
      data: {
        activeUsers: realtimeData.activeUsers,
        topPages: realtimeData.usersByPage.slice(0, 3),
        topSources: realtimeData.usersBySource.slice(0, 3),
        eventSummary: realtimeData.recentEvents.slice(0, 3),
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'ga4-test')
  }
}
