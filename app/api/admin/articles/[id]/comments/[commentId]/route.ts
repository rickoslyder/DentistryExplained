import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'

export async function PATCH(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string; commentId: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    const body = await readBoundedJson<{
      content?: string
      resolved?: boolean
    }>(request)

    // Update comment
    const updateData: Record<string, unknown> = {}
    
    if (body.content !== undefined) {
      updateData.content = body.content
    }
    
    if (body.resolved !== undefined) {
      updateData.resolved = body.resolved
      if (body.resolved) {
        updateData.resolved_by = _adminGuard.profileId
        updateData.resolved_at = new Date().toISOString()
      } else {
        updateData.resolved_by = null
        updateData.resolved_at = null
      }
    }

    const { data: comment, error } = await supabase
      .from('article_comments')
      .update(updateData)
      .eq('id', params.commentId)
      .eq('article_id', params.id)
      .select(`
        *,
        author:profiles!article_comments_author_id_fkey(
          id,
          name,
          email,
          image_url
        ),
        resolved_by_user:profiles!article_comments_resolved_by_fkey(
          id,
          name,
          email,
          image_url
        )
      `)
      .single()

    if (error) {
      console.error('Error updating comment:', error)
      return NextResponse.json({ error: 'Failed to update comment' }, { status: 500 })
    }

    return NextResponse.json(comment)
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-comment-patch')
  }
}

export async function DELETE(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string; commentId: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Delete comment (cascade will handle replies)
    const { error } = await supabase
      .from('article_comments')
      .delete()
      .eq('id', params.commentId)
      .eq('article_id', params.id)

    if (error) {
      console.error('Error deleting comment:', error)
      return NextResponse.json({ error: 'Failed to delete comment' }, { status: 500 })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-comment-delete')
  }
}