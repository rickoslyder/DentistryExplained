import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { withCSRF, withRateLimit, withAudit, withCORS, compose } from '@/lib/api-middleware'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight, readBoundedJson } from '@/lib/primitives/api-boundary'
import {
  buildSafePostgrestIlikeOr,
  escapeHtmlText,
} from '@/lib/primitives/sanitize'
import { sanitizeMdxArticleContent } from '@/lib/primitives/mdx-safe'
import { ARTICLE_STATUSES } from '@/lib/state/workflows'

const articleSchema = z.object({
  title: z.string().min(1, 'Title is required').max(300),
  slug: z.string().min(1, 'Slug is required').max(300).regex(/^[a-z0-9-]+$/),
  content: z.string().min(1, 'Content is required'),
  excerpt: z.string().max(1000).optional(),
  category_id: z.string().uuid('Invalid category'),
  status: z.enum(ARTICLE_STATUSES),
  tags: z.array(z.string().max(100)).max(50).optional().default([]),
  meta_title: z.string().max(200).optional(),
  meta_description: z.string().max(500).optional(),
  meta_keywords: z.array(z.string().max(100)).max(50).optional().default([]),
  is_featured: z.boolean().optional().default(false),
  allow_comments: z.boolean().optional().default(true),
})

const createArticleHandler = compose(
  withAudit({
    action: 'create_article',
    entityType: 'articles',
    includeRequestBody: false,
    includeResponseData: false,
  }),
  withRateLimit(60000, 30),
  withCORS(),
  withCSRF
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('manage_articles', requestId)
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validatedData = articleSchema.parse(body)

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

    const wordCount = sanitizedData.content.split(/\s+/g).filter(Boolean).length
    const readTime = Math.max(1, Math.ceil(wordCount / 225))

    const { data: article, error } = await guard.supabase
      .from('articles')
      .insert({
        ...sanitizedData,
        author_id: guard.profileId,
        read_time: readTime,
        published_at: sanitizedData.status === 'published' ? new Date().toISOString() : null,
      })
      .select()
      .single()

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'create_article', requestId)
    }

    await guard.supabase
      .rpc('save_article_revision', {
        p_article_id: article.id,
        p_author_id: guard.profileId,
        p_change_summary: 'Initial version',
      })
      .then(undefined, (err: unknown) => {
        console.error('Failed to save initial revision:', err)
      })

    return NextResponse.json(article, { status: 201 })
  } catch (error) {
    return handleBoundaryError(error, 'create_article', requestId)
  }
})

const getArticlesHandler = compose(
  withAudit({
    action: 'list_articles',
    entityType: 'articles',
  }),
  withRateLimit(60000, 100),
  withCORS()
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('manage_articles', requestId)
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const status = searchParams.get('status')
    const category = searchParams.get('category')
    const search = searchParams.get('search')
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get('limit') || '50', 10) || 50))
    const offset = Math.max(0, parseInt(searchParams.get('offset') || '0', 10) || 0)

    let query = guard.supabase
      .from('articles')
      .select(
        `
        *,
        category:categories(id, name, slug),
        author:profiles(id, first_name, last_name, email)
      `,
        { count: 'exact' }
      )

    if (status && (ARTICLE_STATUSES as readonly string[]).includes(status)) {
      query = query.eq('status', status)
    }

    if (category) {
      query = query.eq('category_id', category)
    }

    const safeOrFilter = buildSafePostgrestIlikeOr(['title', 'content'], search)
    if (safeOrFilter) {
      query = query.or(safeOrFilter)
    }

    query = query
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    const { data: articles, error, count } = await query

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'get_articles', requestId)
    }

    return NextResponse.json({
      articles: articles || [],
      total: count || 0,
      limit,
      offset,
    })
  } catch (error) {
    return handleBoundaryError(error, 'get_articles', requestId)
  }
})

export const POST = createArticleHandler
export const GET = getArticlesHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'POST', 'OPTIONS'])
}
