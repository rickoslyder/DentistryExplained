import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { parse as csvParse } from 'csv-parse/sync'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedFormData,
  safeJsonParse,
} from '@/lib/primitives/api-boundary'
import { escapeHtmlText } from '@/lib/primitives/sanitize'
import { sanitizeMdxArticleContent } from '@/lib/primitives/mdx-safe'
import {
  ARTICLE_STATUSES,
  canTransitionArticleStatus,
  normalizeArticleStatus,
} from '@/lib/state/workflows'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'

const articleImportSchema = z.object({
  title: z.string().min(1).max(200),
  slug: z.string().min(1).max(200).regex(/^[a-z0-9-]+$/),
  content: z.string().min(1).max(500_000),
  excerpt: z.string().max(1000).optional().nullable(),
  status: z.enum(ARTICLE_STATUSES).default('draft'),
  category_id: z.string().uuid().optional().nullable(),
  tags: z
    .union([
      z.array(z.string().max(100)).max(50),
      z.string().transform((val) =>
        val ? val.split(',').map((tag) => tag.trim()).filter(Boolean).slice(0, 50) : []
      ),
    ])
    .optional()
    .default([]),
  meta_title: z.string().max(60).optional().nullable(),
  meta_description: z.string().max(160).optional().nullable(),
  meta_keywords: z
    .union([
      z.array(z.string().max(100)).max(50),
      z.string().transform((val) =>
        val ? val.split(',').map((kw) => kw.trim()).filter(Boolean).slice(0, 50) : []
      ),
    ])
    .optional()
    .default([]),
  is_featured: z
    .union([z.boolean(), z.string().transform((val) => val === 'true' || val === '1')])
    .default(false),
  allow_comments: z
    .union([z.boolean(), z.string().transform((val) => val === 'true' || val === '1')])
    .default(true),
})

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const formData = await readBoundedFormData(
      request,
      SECURITY_LIMITS.articleImportBytes + 65536
    )
    const file = formData.get('file')
    const format = (formData.get('format') as string) || 'json'
    const duplicateAction = (formData.get('duplicateAction') as string) || 'skip'

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    if (file.size > SECURITY_LIMITS.articleImportBytes) {
      return NextResponse.json(
        { error: 'Import file exceeds maximum allowed size (5MB)' },
        { status: 413 }
      )
    }

    if (format !== 'csv' && format !== 'json') {
      return NextResponse.json({ error: 'Unsupported import format' }, { status: 400 })
    }

    if (!['skip', 'rename', 'update'].includes(duplicateAction)) {
      return NextResponse.json({ error: 'Invalid duplicateAction value' }, { status: 400 })
    }

    const fileContent = await file.text()
    let articles: unknown[] = []

    try {
      if (format === 'csv') {
        articles = csvParse(fileContent, {
          columns: true,
          skip_empty_lines: true,
          trim: true,
          to: SECURITY_LIMITS.maxImportArticles + 1,
        })
      } else {
        const parsed = safeJsonParse<unknown>(fileContent)
        if (!Array.isArray(parsed)) {
          return NextResponse.json({ error: 'JSON import must be an array of articles' }, { status: 400 })
        }
        articles = parsed
      }
    } catch {
      return NextResponse.json(
        { error: 'Invalid file format. Please check your file.' },
        { status: 400 }
      )
    }

    if (articles.length === 0) {
      return NextResponse.json({ error: 'No articles found in the file' }, { status: 400 })
    }

    if (articles.length > SECURITY_LIMITS.maxImportArticles) {
      return NextResponse.json(
        { error: `Maximum ${SECURITY_LIMITS.maxImportArticles} articles per import exceeded` },
        { status: 413 }
      )
    }

    const { data: existingSlugs } = await guard.supabase
      .from('articles')
      .select('slug')

    const existingSlugSet = new Set(existingSlugs?.map((a) => a.slug) || [])

    const { data: categories } = await guard.supabase
      .from('categories')
      .select('id')

    const validCategoryIds = new Set(categories?.map((c) => c.id) || [])

    const results = {
      success: [] as Array<{ index: number; id: string; title: string; slug: string; action: string }>,
      errors: [] as Array<{ index: number; title: string; error: string }>,
      skipped: [] as Array<{ index: number; title: string; slug: string; reason: string }>,
    }

    for (const [index, article] of articles.entries()) {
      const rawTitle =
        typeof article === 'object' && article !== null && 'title' in article
          ? String((article as { title?: unknown }).title || 'Unknown')
          : 'Unknown'

      try {
        const validatedArticle = articleImportSchema.parse(article)
        let targetSlug = validatedArticle.slug
        const isExisting = existingSlugSet.has(targetSlug)

        if (isExisting) {
          if (duplicateAction === 'skip') {
            results.skipped.push({
              index,
              title: validatedArticle.title,
              slug: targetSlug,
              reason: 'Duplicate slug',
            })
            continue
          } else if (duplicateAction === 'rename') {
            let counter = 1
            while (existingSlugSet.has(targetSlug) && counter < 1000) {
              targetSlug = `${validatedArticle.slug}-${counter}`
              counter++
            }
          }
        }

        if (validatedArticle.category_id && !validCategoryIds.has(validatedArticle.category_id)) {
          results.errors.push({
            index,
            title: validatedArticle.title,
            error: 'Invalid category ID',
          })
          continue
        }

        const articleData = {
          ...validatedArticle,
          slug: targetSlug,
          title: escapeHtmlText(validatedArticle.title),
          content: sanitizeMdxArticleContent(validatedArticle.content),
          excerpt: validatedArticle.excerpt ? escapeHtmlText(validatedArticle.excerpt) : null,
          tags: validatedArticle.tags.map((t) => escapeHtmlText(t)),
          meta_title: validatedArticle.meta_title ? escapeHtmlText(validatedArticle.meta_title) : null,
          meta_description: validatedArticle.meta_description ? escapeHtmlText(validatedArticle.meta_description) : null,
          meta_keywords: validatedArticle.meta_keywords.map((k) => escapeHtmlText(k)),
          author_id: guard.profileId,
          updated_at: new Date().toISOString(),
          published_at: validatedArticle.status === 'published' ? new Date().toISOString() : null,
        }

        let result
        let actionTaken = 'created'

        if (duplicateAction === 'update' && isExisting) {
          const { data: existingArticle } = await guard.supabase
            .from('articles')
            .select('id, status, published_at')
            .eq('slug', targetSlug)
            .single()

          if (!existingArticle) {
            results.errors.push({
              index,
              title: validatedArticle.title,
              error: 'Existing article not found for update',
            })
            continue
          }

          const currentStatus = normalizeArticleStatus(existingArticle.status)
          if (!currentStatus || !canTransitionArticleStatus(currentStatus, validatedArticle.status)) {
            results.errors.push({
              index,
              title: validatedArticle.title,
              error: `Illegal article status transition from '${currentStatus ?? 'unknown'}' to '${validatedArticle.status}'`,
            })
            continue
          }

          const preservedPublishedAt =
            validatedArticle.status === 'published'
              ? existingArticle.published_at || new Date().toISOString()
              : existingArticle.published_at

          const { data, error } = await guard.supabase
            .from('articles')
            .update({
              ...articleData,
              published_at: preservedPublishedAt,
            })
            .eq('id', existingArticle.id)
            .eq('status', existingArticle.status)
            .select()
            .maybeSingle()

          if (error) throw error
          if (!data) {
            results.errors.push({
              index,
              title: validatedArticle.title,
              error: 'Article status changed concurrently during import',
            })
            continue
          }
          result = data
          actionTaken = 'updated'
        } else {
          const { data, error } = await guard.supabase
            .from('articles')
            .insert({
              ...articleData,
              created_at: new Date().toISOString(),
            })
            .select()
            .single()

          if (error) throw error
          result = data
          existingSlugSet.add(targetSlug)
        }

        results.success.push({
          index,
          id: result.id,
          title: result.title,
          slug: result.slug,
          action: actionTaken,
        })
      } catch (error) {
        if (error instanceof z.ZodError) {
          results.errors.push({
            index,
            title: rawTitle,
            error: error.errors.map((e) => `${e.path.join('.')}: ${e.message}`).join(', '),
          })
        } else {
          results.errors.push({
            index,
            title: rawTitle,
            error: 'Failed to import article row',
          })
        }
      }
    }

    await guard.supabase
      .from('activity_logs')
      .insert({
        user_id: guard.profileId,
        action: 'import',
        resource_type: 'articles',
        resource_id: 'bulk',
        resource_name: `Imported ${results.success.length} articles`,
        metadata: {
          total_processed: articles.length,
          success_count: results.success.length,
          error_count: results.errors.length,
          skipped_count: results.skipped.length,
          format,
          duplicate_action: duplicateAction,
        },
      })
      .then(undefined, () => {})

    return NextResponse.json({
      message: `Import completed. ${results.success.length} articles imported successfully.`,
      results,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-articles-import')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
