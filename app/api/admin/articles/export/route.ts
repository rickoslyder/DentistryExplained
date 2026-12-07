import { NextRequest, NextResponse } from 'next/server'
import { parse } from 'json2csv'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { neutralizeCsvRow } from '@/lib/primitives/sanitize'
import { ARTICLE_STATUSES } from '@/lib/state/workflows'

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const { searchParams } = new URL(request.url)
    const format = searchParams.get('format') || 'json'
    const status = searchParams.get('status')
    const startDate = searchParams.get('startDate')
    const endDate = searchParams.get('endDate')
    const categoryId = searchParams.get('categoryId')

    let query = guard.supabase
      .from('articles')
      .select(`
        id,
        title,
        slug,
        content,
        excerpt,
        status,
        tags,
        meta_title,
        meta_description,
        meta_keywords,
        is_featured,
        allow_comments,
        views,
        created_at,
        updated_at,
        published_at,
        scheduled_at,
        category:categories(id, name, slug),
        author:profiles!articles_author_id_fkey(id, email, first_name, last_name)
      `)
      .order('created_at', { ascending: false })

    if (status && status !== 'all' && (ARTICLE_STATUSES as readonly string[]).includes(status)) {
      query = query.eq('status', status)
    }

    if (categoryId) {
      query = query.eq('category_id', categoryId)
    }

    if (startDate) {
      query = query.gte('created_at', startDate)
    }

    if (endDate) {
      query = query.lte('created_at', endDate)
    }

    const { data: articles, error } = await query

    if (error) {
      console.error('Error fetching articles for export:', error.message)
      return NextResponse.json({ error: 'Failed to fetch articles' }, { status: 500 })
    }

    const exportData = (articles || []).map((article: any) => {
      const cat = Array.isArray(article.category) ? article.category[0] : article.category
      const author = Array.isArray(article.author) ? article.author[0] : article.author
      return {
        id: article.id,
        title: article.title,
        slug: article.slug,
        content: article.content,
        excerpt: article.excerpt || '',
        status: article.status,
        category_id: cat?.id || '',
        category_name: cat?.name || '',
        category_slug: cat?.slug || '',
        tags: Array.isArray(article.tags) ? article.tags.join(', ') : '',
        meta_title: article.meta_title || '',
        meta_description: article.meta_description || '',
        meta_keywords: Array.isArray(article.meta_keywords) ? article.meta_keywords.join(', ') : '',
        is_featured: article.is_featured,
        allow_comments: article.allow_comments,
        views: article.views || 0,
        author_id: author?.id || '',
        author_email: author?.email || '',
        author_name:
          author?.first_name && author?.last_name
            ? `${author.first_name} ${author.last_name}`
            : '',
        created_at: article.created_at,
        updated_at: article.updated_at,
        published_at: article.published_at || '',
        scheduled_at: article.scheduled_at || '',
      }
    })

    if (format === 'csv') {
      try {
        const safeCsvRows = exportData.map((row) => neutralizeCsvRow(row))
        const csv = parse(safeCsvRows, {
          fields: [
            'id', 'title', 'slug', 'excerpt', 'status',
            'category_id', 'category_name', 'category_slug',
            'tags', 'meta_title', 'meta_description', 'meta_keywords',
            'is_featured', 'allow_comments', 'views',
            'author_id', 'author_email', 'author_name',
            'created_at', 'updated_at', 'published_at', 'scheduled_at',
            'content',
          ],
        })

        const filename = `articles-export-${new Date().toISOString().split('T')[0]}.csv`

        return new NextResponse(csv, {
          headers: {
            'Content-Type': 'text/csv; charset=utf-8',
            'Content-Disposition': `attachment; filename="${filename}"`,
            'X-Content-Type-Options': 'nosniff',
          },
        })
      } catch (csvError) {
        console.error('CSV conversion error:', csvError)
        return NextResponse.json({ error: 'Failed to convert to CSV' }, { status: 500 })
      }
    }

    const filename = `articles-export-${new Date().toISOString().split('T')[0]}.json`

    return new NextResponse(JSON.stringify(exportData, null, 2), {
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-articles-export')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
