import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'

export async function GET(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    const { searchParams } = new URL(request.url)
    const revisionId = searchParams.get('revision_id')
    const lineNumber = searchParams.get('line_number')
    const summary = searchParams.get('summary') === 'true'

    // Build query
    let query: any = supabase
      .from('article_comments')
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
      .eq('article_id', params.id)

    if (revisionId) {
      query = query.eq('revision_id', revisionId)
    }

    if (lineNumber) {
      query = query.eq('line_number', parseInt(lineNumber))
    }

    if (summary) {
      query = query.select(`
        id,
        article_id,
        author_id,
        content,
        line_number,
        resolved,
        created_at,
        author:profiles!article_comments_author_id_fkey(
          name,
          image_url
        )
      `)
    }

    query = query.order('created_at', { ascending: false })

    const { data: comments, error } = await query

    if (error) {
      console.error('Error fetching comments:', error)
      return NextResponse.json({ error: 'Failed to fetch comments' }, { status: 500 })
    }

    return NextResponse.json(comments || [])
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-comments-get')
  }
}

export async function POST(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase
    const body = await readBoundedJson<{
      content?: string
      revision_id?: string | null
      line_number?: number | null
      selection_start?: number | null
      selection_end?: number | null
      parent_comment_id?: string | null
    }>(request)

    // Create comment
    const { data: comment, error } = await supabase
      .from('article_comments')
      .insert({
        article_id: params.id,
        author_id: _adminGuard.profileId,
        content: body.content,
        revision_id: body.revision_id || null,
        line_number: body.line_number || null,
        selection_start: body.selection_start || null,
        selection_end: body.selection_end || null,
        parent_comment_id: body.parent_comment_id || null
      })
      .select(`
        *,
        author:profiles!article_comments_author_id_fkey(
          id,
          name,
          email,
          image_url
        )
      `)
      .single()

    if (error) {
      console.error('Error creating comment:', error)
      return NextResponse.json({ error: 'Failed to create comment' }, { status: 500 })
    }

    return NextResponse.json(comment)
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-comments-post')
  }
}