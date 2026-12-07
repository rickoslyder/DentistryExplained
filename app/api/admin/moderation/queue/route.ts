import { NextRequest, NextResponse } from 'next/server'
import { ReviewQueue } from '@/lib/moderation'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('moderate_comments')
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const contentType = searchParams.get('contentType')
    const priority = searchParams.get('priority')
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '20', 10) || 20))
    const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)

    const options: any = { limit, offset }
    if (contentType && contentType !== 'all') {
      options.contentType = contentType
    }
    if (priority && priority !== 'all') {
      options.priority = priority
    }

    const result = await ReviewQueue.getPendingItems(options)

    const enrichedItems = await Promise.all(
      result.items.map(async (item) => {
        const { data: profile } = await guard.supabase
          .from('profiles')
          .select('username, reputation_score, reputation_level')
          .eq('id', item.authorId)
          .single()

        return {
          ...item,
          authorName: profile?.username || 'Unknown',
          authorReputation: profile?.reputation_level || 'new',
        }
      })
    )

    return NextResponse.json({
      items: enrichedItems,
      total: result.total,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-moderation-queue')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
