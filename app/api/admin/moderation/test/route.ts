import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { testModeration } from '@/lib/moderation/utils'
import { ModerationAggregator } from '@/lib/moderation'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

const testSchema = z.object({
  content: z.string().min(1).max(5000),
})

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('moderate_comments')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { content } = testSchema.parse(body)

    const basicTests = await testModeration(content)
    const fullResult = await ModerationAggregator.moderate({
      id: 'test-' + Date.now(),
      type: 'comment',
      content,
      authorId: guard.profileId,
      source: 'test',
      createdAt: new Date(),
    })

    return NextResponse.json({
      basicTests,
      fullResult,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-moderation-test')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
