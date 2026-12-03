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
  canRoleModerateComment,
  normalizeModerationStatus,
} from '@/lib/state/workflows'

const updateReportSchema = z.object({
  id: z.string().uuid().optional(),
  status: z.enum(['pending', 'reviewed', 'resolved', 'dismissed']),
  commentAction: z.enum(['approved', 'rejected', 'flagged']).optional(),
})

const getReportsHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('moderate_comments', requestId)
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50', 10) || 50))
    const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)

    let query = guard.supabase
      .from('comment_reports')
      .select(
        `
        *,
        comments (
          id,
          content,
          status,
          user_id,
          profiles (first_name, last_name, email)
        ),
        reporter:profiles!comment_reports_reporter_id_fkey (
          first_name,
          last_name,
          email,
          avatar_url
        ),
        reviewer:profiles!comment_reports_reviewed_by_fkey (
          first_name,
          last_name,
          email
        )
      `,
        { count: 'exact' }
      )
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    if (status && ['pending', 'reviewed', 'resolved', 'dismissed'].includes(status)) {
      query = query.eq('status', status)
    }

    const { data, error, count } = await query
    if (error) {
      return ApiErrors.fromDatabaseError(error, 'get_reports', requestId)
    }

    return NextResponse.json({
      reports: data || [],
      total: count || 0,
      limit,
      offset,
    })
  } catch (error) {
    return handleBoundaryError(error, 'get_reports', requestId)
  }
})

const updateReportHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('moderate_comments', requestId)
    if (!guard.ok) return guard.response

    const rawBody = await readBoundedJson(request)
    const validatedData = updateReportSchema.parse(rawBody)

    const url = new URL(request.url)
    const reportId = validatedData.id || url.searchParams.get('id')
    if (!reportId || !z.string().uuid().safeParse(reportId).success) {
      return ApiErrors.invalidInput('Valid report ID is required', undefined, requestId)
    }

    const { data: report } = await guard.supabase
      .from('comment_reports')
      .select('comment_id, comments(status)')
      .eq('id', reportId)
      .single()

    if (!report) {
      return ApiErrors.notFound('Report', 'update_report', requestId)
    }

    if (validatedData.commentAction) {
      const commentObj = Array.isArray((report as any).comments)
        ? (report as any).comments[0]
        : (report as any).comments
      const currentStatus = normalizeModerationStatus(commentObj?.status)
      if (!currentStatus) {
        return ApiErrors.conflict(
          'Comment has missing or unrecognized moderation status',
          undefined,
          requestId
        )
      }
      if (!canRoleModerateComment(guard.role, currentStatus, validatedData.commentAction)) {
        return ApiErrors.conflict(
          `Illegal moderation transition from '${currentStatus}' to '${validatedData.commentAction}'`,
          undefined,
          requestId
        )
      }

      // Enforce atomic CAS on comments.status BEFORE marking report resolved
      const { data: updatedComment, error: commentError } = await guard.supabase
        .from('comments')
        .update({
          status: validatedData.commentAction,
          updated_at: new Date().toISOString(),
        })
        .eq('id', report.comment_id)
        .eq('status', commentObj.status)
        .select('id')
        .maybeSingle()

      if (commentError) {
        return ApiErrors.fromDatabaseError(commentError, 'update_comment_status', requestId)
      }
      if (!updatedComment) {
        return ApiErrors.conflict(
          'Comment moderation status changed concurrently; reload and retry',
          undefined,
          requestId
        )
      }
    }

    const { error: reportError } = await guard.supabase
      .from('comment_reports')
      .update({
        status: validatedData.status,
        reviewed_by: guard.profileId,
        reviewed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', reportId)

    if (reportError) {
      return ApiErrors.fromDatabaseError(reportError, 'update_report', requestId)
    }

    await guard.supabase
      .from('activity_logs')
      .insert({
        user_id: guard.profileId,
        action: 'review_report',
        resource_type: 'comment_report',
        resource_id: reportId,
        details: {
          status: validatedData.status,
          comment_action: validatedData.commentAction,
        },
      })
      .then(undefined, () => {})

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'update_report', requestId)
  }
})

export const GET = getReportsHandler
export const PATCH = updateReportHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'PATCH', 'OPTIONS'])
}
