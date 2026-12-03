import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { serverAnalytics } from '@/lib/analytics-server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, readBoundedJson } from '@/lib/primitives/api-boundary'

const customEventSchema = z.object({
  eventName: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_]+$/),
  parameters: z.record(z.unknown()).optional(),
  userId: z.string().max(128).optional(),
})

export async function GET() {
  try {
    const guard = await requireAdminAction('view_analytics')
    if (!guard.ok) return guard.response

    const isConfigured = serverAnalytics.isConfigured()
    if (!isConfigured) {
      return NextResponse.json({
        configured: false,
        message: 'Server analytics not configured.',
      })
    }

    const testUserId = 'test-user-' + Date.now()
    const testSessionId = 'test-session-' + Date.now()

    await serverAnalytics.trackSearch('test dental implants', 10, 'article', testUserId)
    await serverAnalytics.trackChatSession('created', testSessionId, testUserId, 5)
    await serverAnalytics.trackProfessionalVerification('started', testUserId, '1234567')
    await serverAnalytics.trackApiCall('/api/test', 'GET', 200, 123, testUserId)
    await serverAnalytics.flush()

    return NextResponse.json({
      configured: true,
      message: 'Test events sent to GA4',
      userId: testUserId,
      sessionId: testSessionId,
    })
  } catch (error) {
    return handleBoundaryError(error, 'server-analytics-test-get')
  }
}

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('view_analytics')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { eventName, parameters, userId } = customEventSchema.parse(body)

    await serverAnalytics.trackEvent(
      eventName,
      (parameters || {}) as any,
      userId ? { user_id: userId } : undefined,
      undefined,
      userId
    )
    await serverAnalytics.flush()

    return NextResponse.json({
      success: true,
      message: `Event "${eventName}" tracked successfully`,
    })
  } catch (error) {
    return handleBoundaryError(error, 'server-analytics-test-post')
  }
}
