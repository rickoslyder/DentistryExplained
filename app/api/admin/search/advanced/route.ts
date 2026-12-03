import { NextRequest, NextResponse } from 'next/server'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { withRateLimit, compose } from '@/lib/api-middleware'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { ARTICLE_STATUSES } from '@/lib/state/workflows'
import { z } from 'zod'

const advancedSearchSchema = z.object({
  query: z.string().max(200).optional(),
  filters: z
    .object({
      status: z.array(z.enum(ARTICLE_STATUSES)).optional(),
      categories: z.array(z.string()).optional(),
      authors: z.array(z.string()).optional(),
      tags: z.array(z.string()).optional(),
      dateRange: z
        .object({
          start: z.string().datetime().optional(),
          end: z.string().datetime().optional(),
        })
        .optional(),
      readingLevel: z.array(z.enum(['basic', 'intermediate', 'advanced'])).optional(),
      contentType: z.array(z.enum(['article', 'guide', 'news', 'research'])).optional(),
      hasImages: z.boolean().optional(),
      wordCountRange: z
        .object({
          min: z.number().min(0).optional(),
          max: z.number().min(0).optional(),
        })
        .optional(),
    })
    .optional(),
  sort: z
    .object({
      field: z.enum(['relevance', 'date', 'title', 'views', 'readTime']).default('relevance'),
      order: z.enum(['asc', 'desc']).default('desc'),
    })
    .optional(),
  pagination: z
    .object({
      page: z.number().min(1).default(1),
      limit: z.number().min(1).max(100).default(20),
    })
    .optional(),
})

const advancedSearchHandler = compose(
  withRateLimit(60000, 100)
)(async (request: NextRequest) => {
  const requestId = getRequestId(request)

  try {
    const guard = await requireAdminAction('manage_articles', requestId)
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const params = advancedSearchSchema.parse(body)

    const supabase = guard.supabase
    const {
      query,
      filters = {},
      sort = { field: 'relevance', order: 'desc' },
      pagination = { page: 1, limit: 20 },
    } = params

    const offset = (pagination.page - 1) * pagination.limit

    const { data: searchResults, error } = await supabase.rpc('search_articles_advanced', {
      search_query: query || null,
      filter_status: filters.status || null,
      filter_categories: filters.categories || null,
      filter_authors: filters.authors || null,
      filter_tags: filters.tags || null,
      filter_date_start: filters.dateRange?.start || null,
      filter_date_end: filters.dateRange?.end || null,
      filter_reading_level: filters.readingLevel || null,
      filter_content_type: filters.contentType || null,
      filter_has_images: filters.hasImages ?? null,
      filter_word_count_min: filters.wordCountRange?.min || null,
      filter_word_count_max: filters.wordCountRange?.max || null,
      sort_field: sort.field,
      sort_order: sort.order,
      result_limit: pagination.limit,
      result_offset: offset,
    })

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'advanced_search', requestId)
    }

    const { count } = await supabase
      .from('articles')
      .select('*', { count: 'exact', head: true })
      .match(filters.status ? { status: filters.status[0] } : {})

    const enrichedResults = await Promise.all(
      ((searchResults as any[]) || []).map(async (article) => {
        const { data: category } = await supabase
          .from('categories')
          .select('id, name, slug')
          .eq('id', article.category_id)
          .single()

        const { data: author } = await supabase
          .from('profiles')
          .select('id, first_name, last_name, email')
          .eq('id', article.author_id)
          .single()

        return {
          ...article,
          category: category || { id: article.category_id, name: 'Unknown', slug: 'unknown' },
          author: author || { id: article.author_id, first_name: 'Unknown', last_name: 'Author', email: '' },
        }
      })
    )

    const aggregations = await getSearchAggregations(supabase)

    await supabase
      .from('activity_logs')
      .insert({
        user_id: guard.profileId,
        action: 'advanced_search',
        resource_type: 'article',
        resource_id: null,
        details: {
          query,
          filters,
          results_count: (searchResults as any[])?.length || 0,
          page: pagination.page,
        },
      })
      .then(undefined, () => {})

    return NextResponse.json({
      results: enrichedResults,
      pagination: {
        page: pagination.page,
        limit: pagination.limit,
        total: count || 0,
        totalPages: Math.ceil((count || 0) / pagination.limit),
      },
      aggregations,
      query: {
        text: query,
        filters,
        sort,
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'advanced_search', requestId)
  }
})

async function getSearchAggregations(supabase: any) {
  try {
    const { data: categories } = await supabase
      .from('categories')
      .select(`
        id,
        name,
        slug,
        articles!inner(id)
      `)
      .eq('articles.status', 'published')

    const { data: authors } = await supabase
      .from('profiles')
      .select(`
        id,
        first_name,
        last_name,
        articles!articles_author_id_fkey!inner(id)
      `)
      .eq('articles.status', 'published')

    const { data: statusCounts } = await supabase
      .from('articles')
      .select('status', { count: 'exact' })

    const { data: readingLevels } = await supabase
      .from('articles')
      .select('reading_level')
      .eq('status', 'published')
      .not('reading_level', 'is', null)

    const categoryAggregations =
      (categories || []).map((cat: any) => ({
        id: cat.id,
        name: cat.name,
        slug: cat.slug,
        count: cat.articles?.length || 0,
      }))

    const authorAggregations =
      (authors || []).map((author: any) => ({
        id: author.id,
        name: `${author.first_name} ${author.last_name}`,
        count: author.articles?.length || 0,
      }))

    const readingLevelCounts = (readingLevels || []).reduce((acc: Record<string, number>, item: any) => {
      if (typeof item.reading_level === 'string') {
        acc[item.reading_level] = (acc[item.reading_level] || 0) + 1
      }
      return acc
    }, {})

    return {
      categories: categoryAggregations,
      authors: authorAggregations,
      readingLevels: readingLevelCounts,
      totalResults: statusCounts?.length || 0,
    }
  } catch {
    return {
      categories: [],
      authors: [],
      readingLevels: {},
      totalResults: 0,
    }
  }
}

export const POST = advancedSearchHandler

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
