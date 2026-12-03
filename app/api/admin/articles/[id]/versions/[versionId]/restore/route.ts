import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { sanitizeMdxArticleContent } from '@/lib/primitives/mdx-safe'
import {
  canTransitionArticleStatus,
  normalizeArticleStatus,
} from '@/lib/state/workflows'
import { logActivity } from '@/lib/activity-logger'
import { serverAnalytics } from '@/lib/analytics-server'

// POST /api/admin/articles/[id]/versions/[versionId]/restore - Restore a version
export async function POST(
  _request: NextRequest,
  _routeContext: { params: Promise<{ id: string; versionId: string }> }
) {
  try {
    const params = await _routeContext.params
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const { data: currentArticle, error: articleError } = await guard.supabase
      .from('articles')
      .select('id, status, published_at')
      .eq('id', params.id)
      .single()

    if (articleError || !currentArticle) {
      return NextResponse.json({ error: 'Article not found' }, { status: 404 })
    }

    const { data: version, error: versionError } = await guard.supabase
      .from('article_revisions')
      .select('*')
      .eq('id', params.versionId)
      .eq('article_id', params.id)
      .single()

    if (versionError || !version) {
      return NextResponse.json({ error: 'Version not found' }, { status: 404 })
    }

    const currentStatus = normalizeArticleStatus(currentArticle.status)
    const targetStatus = normalizeArticleStatus(version.status)

    if (!currentStatus || !targetStatus) {
      return NextResponse.json(
        { error: 'Unrecognized article or revision status; restore refused' },
        { status: 409 }
      )
    }

    if (!canTransitionArticleStatus(currentStatus, targetStatus)) {
      return NextResponse.json(
        {
          error: `Illegal article status transition from '${currentStatus}' to '${targetStatus}' on version restore`,
        },
        { status: 409 }
      )
    }

    // Save current state as a new revision before restoring
    const { error: saveError } = await guard.supabase.rpc('save_article_revision', {
      p_article_id: params.id,
      p_author_id: guard.profileId,
      p_change_summary: `Before restoring to revision #${version.revision_number}`,
    })

    if (saveError) {
      console.error('Failed to save current state:', saveError.message)
    }

    const publishedAt =
      targetStatus === 'published'
        ? currentArticle.published_at || new Date().toISOString()
        : currentArticle.published_at

    // Restore the version with atomic CAS on current status + sanitized MDX content
    const { data: restoredArticle, error: restoreError } = await guard.supabase
      .from('articles')
      .update({
        title: version.title,
        content: typeof version.content === 'string' ? sanitizeMdxArticleContent(version.content) : version.content,
        excerpt: version.excerpt,
        category_id: version.category_id,
        tags: version.tags,
        meta_title: version.meta_title,
        meta_description: version.meta_description,
        meta_keywords: version.meta_keywords,
        status: targetStatus,
        published_at: publishedAt,
        is_featured: version.is_featured,
        allow_comments: version.allow_comments,
        featured_image: version.featured_image,
        updated_at: new Date().toISOString(),
      })
      .eq('id', params.id)
      .eq('status', currentArticle.status)
      .select()
      .maybeSingle()

    if (restoreError) {
      console.error('Restore error:', restoreError.message)
      return NextResponse.json({ error: 'Failed to restore version' }, { status: 500 })
    }

    if (!restoredArticle) {
      return NextResponse.json(
        { error: 'Article status changed concurrently; reload and retry restore' },
        { status: 409 }
      )
    }

    // Create a new revision for the restore action
    const { error: newRevisionError } = await guard.supabase.rpc('save_article_revision', {
      p_article_id: params.id,
      p_author_id: guard.profileId,
      p_change_summary: `Restored from revision #${version.revision_number}`,
    })

    if (newRevisionError) {
      console.error('Failed to save restore revision:', newRevisionError.message)
    }

    // Log the restore activity
    await logActivity({
      userId: guard.profileId,
      action: 'update',
      resourceType: 'article',
      resourceId: params.id,
      resourceName: restoredArticle.title,
      metadata: {
        action: 'restore_version',
        restored_from_revision: version.revision_number,
        version_id: params.versionId,
      },
    }).catch(() => {})

    // Track server-side analytics (non-blocking)
    serverAnalytics
      .trackContentVersion('restored', params.id, params.versionId, guard.profileId)
      .catch((err) => console.error('[Analytics] Failed to track version restore:', err))

    return NextResponse.json({
      success: true,
      article: restoredArticle,
      message: `Successfully restored to revision #${version.revision_number}`,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-version-restore')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
