import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { withRateLimit, compose } from '@/lib/api-middleware'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import {
  escapePostgrestFilterValue,
  sanitizeHtmlSafe,
} from '@/lib/primitives/sanitize'
import {
  MODERATION_STATUSES,
  canRoleModerateComment,
  normalizeModerationStatus,
} from '@/lib/state/workflows'

const updateCommentSchema = z.object({
  id: z.string().uuid().optional(),
  status: z.enum(MODERATION_STATUSES).optional(),
  content: z.string().max(10_000).optional(),
})

const getCommentsHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('moderate_comments', requestId)
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const articleId = searchParams.get('article_id')
    const userId = searchParams.get('user_id')
    const search = searchParams.get('search')
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50', 10) || 50))
    const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)

    let query = guard.supabase
      .from('comments')
      .select(
        `
        *,
        articles (title, slug),
        profiles (first_name, last_name, email, avatar_url),
        comment_reports (id, reason, status),
        _count:comment_reactions(count)
      `,
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    if (status && (MODERATION_STATUSES as readonly string[]).includes(status)) {
      query = query.eq('status', status)
    }
    if (articleId) {
      query = query.eq('article_id', articleId)
    }
    if (userId) {
      query = query.eq('user_id', userId)
    }
    if (search) {
      const escaped = escapePostgrestFilterValue(search)
      if (escaped) {
        query = query.ilike('content', `%${escaped}%`)
      }
    }

    const { data, error, count } = await query
    if (error) {
      return ApiErrors.fromDatabaseError(error, 'get_comments', requestId)
    }

    return NextResponse.json({
      comments: data || [],
      total: count || 0,
      limit,
      offset,
    })
  } catch (error) {
    return handleBoundaryError(error, 'get_comments', requestId)
  }
})

const updateCommentHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('moderate_comments', requestId)
    if (!guard.ok) return guard.response

    const rawBody = await readBoundedJson(request)
    const validatedData = updateCommentSchema.parse(rawBody)

    const url = new URL(request.url)
    const commentId = validatedData.id || url.searchParams.get('id')
    if (!commentId || !z.string().uuid().safeParse(commentId).success) {
      return ApiErrors.invalidInput('Valid comment ID is required', undefined, requestId)
    }

    const { data: existing, error: fetchError } = await guard.supabase
      .from('comments')
      .select('id, status')
      .eq('id', commentId)
      .single()

    if (fetchError || !existing) {
      return ApiErrors.notFound('Comment', 'update_comment', requestId)
    }

    if (validatedData.status) {
      const currentStatus = normalizeModerationStatus(existing.status)
      if (!currentStatus) {
        return ApiErrors.conflict('Comment has unrecognized moderation status', undefined, requestId)
      }
      if (!canRoleModerateComment(guard.role, currentStatus, validatedData.status)) {
        return ApiErrors.conflict(
          `Illegal moderation transition from '${currentStatus}' to '${validatedData.status}'`,
          undefined,
          requestId
        )
      }
    }

    const updatePayload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }
    if (validatedData.status) updatePayload.status = validatedData.status
    if (validatedData.content !== undefined) {
      updatePayload.content = sanitizeHtmlSafe(validatedData.content, 'user')
    }

    const { data, error } = await guard.supabase
      .from('comments')
      .update(updatePayload)
      .eq('id', commentId)
      .eq('status', existing.status)
      .select()
      .single()

    if (error || !data) {
      return ApiErrors.conflict('Comment was modified concurrently', undefined, requestId)
    }

    await guard.supabase
      .from('activity_logs')
      .insert({
        user_id: guard.profileId,
        action: 'moderate',
        resource_type: 'comment',
        resource_id: commentId,
        details: { changes: updatePayload },
      })
      .then(undefined, () => {})

    return NextResponse.json({ comment: data })
  } catch (error) {
    return handleBoundaryError(error, 'update_comment', requestId)
  }
})

const deleteCommentHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('moderate_comments', requestId)
    if (!guard.ok) return guard.response

    const url = new URL(request.url)
    const commentId = url.searchParams.get('id')
    if (!commentId || !z.string().uuid().safeParse(commentId).success) {
      return ApiErrors.invalidInput('Valid comment ID is required', undefined, requestId)
    }

    const { data: comment } = await guard.supabase
      .from('comments')
      .select('content, article_id')
      .eq('id', commentId)
      .single()

    const { error } = await guard.supabase
      .from('comments')
      .delete()
      .eq('id', commentId)

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'delete_comment', requestId)
    }

    await guard.supabase
      .from('activity_logs')
      .insert({
        user_id: guard.profileId,
        action: 'delete',
        resource_type: 'comment',
        resource_id: commentId,
        details: {
          content_preview: comment?.content?.substring(0, 100),
          article_id: comment?.article_id,
        },
      })
      .then(undefined, () => {})

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'delete_comment', requestId)
  }
})

export const GET = getCommentsHandler
export const PATCH = updateCommentHandler
export const DELETE = deleteCommentHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'PATCH', 'DELETE', 'OPTIONS'])
}
