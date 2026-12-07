import { NextRequest, NextResponse } from 'next/server'
import { UserReputation } from '@/lib/moderation'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('moderate_comments')
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const timeframe = searchParams.get('timeframe') || 'all'
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '10', 10) || 10))

    const result = await UserReputation.getLeaderboard({
      limit,
      timeframe: timeframe as any,
    })

    return NextResponse.json(result)
  } catch (error) {
    return handleBoundaryError(error, 'admin-moderation-leaderboard')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
