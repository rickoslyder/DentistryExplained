import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { escapeHtmlText } from '@/lib/primitives/sanitize'
import { sanitizeMdxArticleContent } from '@/lib/primitives/mdx-safe'
import {
  ARTICLE_STATUSES,
  canTransitionArticleStatus,
  normalizeArticleStatus,
} from '@/lib/state/workflows'
import { logActivity, formatResourceName, ActivityMetadata } from '@/lib/activity-logger'

const updateArticleSchema = z.object({
  title: z.string().min(1, 'Title is required').max(300),
  slug: z.string().min(1, 'Slug is required').max(300).regex(/^[a-z0-9-]+$/),
  content: z.string().min(1, 'Content is required'),
  excerpt: z.string().max(1000).optional(),
  category_id: z.string().uuid('Invalid category'),
  status: z.enum(ARTICLE_STATUSES),
  tags: z.array(z.string().max(100)).max(50).optional(),
  meta_title: z.string().max(200).optional(),
  meta_description: z.string().max(500).optional(),
  meta_keywords: z.array(z.string().max(100)).max(50).optional(),
  is_featured: z.boolean(),
  allow_comments: z.boolean(),
  changeNotes: z.string().max(500).optional(),
})

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)

    const { data: article, error } = await guard.supabase
      .from('articles')
      .select('*')
      .eq('id', id)
      .single()

    if (error || !article) {
      return NextResponse.json({ error: 'Article not found' }, { status: 404 })
    }

    return NextResponse.json({ article })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-get')
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const rawBody = await readBoundedJson(request)
    const { changeNotes, ...validatedData } = updateArticleSchema.parse(rawBody)

    const sanitizedData = {
      ...validatedData,
      title: escapeHtmlText(validatedData.title),
      slug: validatedData.slug,
      content: sanitizeMdxArticleContent(validatedData.content),
      excerpt: validatedData.excerpt ? escapeHtmlText(validatedData.excerpt) : undefined,
      tags: validatedData.tags?.map((tag) => escapeHtmlText(tag)) || [],
      meta_title: validatedData.meta_title ? escapeHtmlText(validatedData.meta_title) : undefined,
      meta_description: validatedData.meta_description ? escapeHtmlText(validatedData.meta_description) : undefined,
      meta_keywords: validatedData.meta_keywords?.map((kw) => escapeHtmlText(kw)) || [],
    }

    const { data: existingSlug } = await guard.supabase
      .from('articles')
      .select('id')
      .eq('slug', sanitizedData.slug)
      .neq('id', id)
      .single()

    if (existingSlug) {
      return NextResponse.json(
        { error: 'An article with this slug already exists' },
        { status: 400 }
      )
    }

    const { data: originalArticle } = await guard.supabase
      .from('articles')
      .select('*')
      .eq('id', id)
      .single()

    if (!originalArticle) {
      return NextResponse.json({ error: 'Article not found' }, { status: 404 })
    }

    const currentStatus = normalizeArticleStatus(originalArticle.status)
    if (!currentStatus) {
      return NextResponse.json(
        { error: 'Article has an unrecognized status; update refused' },
        { status: 409 }
      )
    }
    if (!canTransitionArticleStatus(currentStatus, sanitizedData.status)) {
      return NextResponse.json(
        {
          error: `Illegal article status transition from '${currentStatus}' to '${sanitizedData.status}'`,
        },
        { status: 409 }
      )
    }

    await guard.supabase
      .rpc('save_article_revision', {
        p_article_id: id,
        p_author_id: guard.profileId,
        p_change_summary: changeNotes || null,
      })
      .then(undefined, (err: unknown) => {
        console.error('Failed to save revision:', err)
      })

    const publishedAt =
      sanitizedData.status === 'published'
        ? originalArticle.published_at || new Date().toISOString()
        : originalArticle.published_at

    // Atomic CAS on status prevents concurrent draft->published + draft->draft race from reverting published->draft
    const { data: article, error } = await guard.supabase
      .from('articles')
      .update({
        ...sanitizedData,
        updated_at: new Date().toISOString(),
        published_at: publishedAt,
      })
      .eq('id', id)
      .eq('status', originalArticle.status)
      .select()
      .maybeSingle()

    if (error) {
      console.error('Update error:', error.message)
      return NextResponse.json({ error: 'Failed to update article' }, { status: 500 })
    }
    if (!article) {
      return NextResponse.json(
        { error: 'Article status changed concurrently; reload and retry' },
        { status: 409 }
      )
    }

    await logActivity({
      userId: guard.profileId,
      action: 'update',
      resourceType: 'article',
      resourceId: article.id,
      resourceName: formatResourceName('article', article),
      metadata: ActivityMetadata.articleUpdate({
        before: originalArticle,
        after: article,
      }),
    }).catch(() => {})

    return NextResponse.json({ article })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-update')
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('delete_articles')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)

    const { data: article } = await guard.supabase
      .from('articles')
      .select('*')
      .eq('id', id)
      .single()

    const { error } = await guard.supabase
      .from('articles')
      .delete()
      .eq('id', id)

    if (error) {
      console.error('Delete error:', error.message)
      return NextResponse.json({ error: 'Failed to delete article' }, { status: 500 })
    }

    if (article) {
      await logActivity({
        userId: guard.profileId,
        action: 'delete',
        resourceType: 'article',
        resourceId: id,
        resourceName: formatResourceName('article', article),
        metadata: {
          title: article.title,
          status: article.status,
        },
      }).catch(() => {})
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'admin-article-delete')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'PUT', 'DELETE', 'OPTIONS'])
}
