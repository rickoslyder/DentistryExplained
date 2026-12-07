import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ReviewQueue } from '@/lib/moderation'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

const reviewSchema = z.object({
  decision: z.enum(['approve', 'reject', 'edit', 'warn', 'ban', 'shadowban']),
  notes: z.string().max(1000).optional(),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('moderate_comments')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { decision, notes } = reviewSchema.parse(body)
    const { id } = await Promise.resolve(params)

    // Only full admins may issue account bans / shadowbans
    if ((decision === 'ban' || decision === 'shadowban') && guard.role !== 'admin') {
      return NextResponse.json(
        { error: 'Admin role required for account ban actions' },
        { status: 403 }
      )
    }

    const result = await ReviewQueue.reviewItem(
      id,
      guard.profileId,
      decision,
      notes
    )

    return NextResponse.json(result)
  } catch (error) {
    if (error instanceof Error && error.message.includes('already reviewed')) {
      return NextResponse.json({ error: error.message }, { status: 409 })
    }
    return handleBoundaryError(error, 'admin-moderation-review')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
