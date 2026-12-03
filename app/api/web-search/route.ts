import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { webSearch, searchDentalResearch, searchNHSInfo, searchDentalNews } from '@/lib/web-search'
import { requireAuthenticated } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, readBoundedJson } from '@/lib/primitives/api-boundary'
import { rateLimiters } from '@/lib/rate-limiter'

// Request schema (authentication is ALWAYS mandatory; never client-controlled)
const searchRequestSchema = z.object({
  query: z.string().min(1).max(500),
  searchType: z.enum(['general', 'medical', 'news', 'academic']).optional(),
  specializedSearch: z.enum(['research', 'nhs', 'news']).optional(),
  maxResults: z.number().int().min(1).max(50).optional(),
})

export async function POST(request: NextRequest) {
  return rateLimiters.search(request, async () => {
    try {
      // Fail-closed: always require an authenticated session
      const authResult = await requireAuthenticated()
      if (!authResult.ok) {
        return authResult.response
      }

      const body = await readBoundedJson(request)
      const params = searchRequestSchema.parse(body)

      // Log search query (without results for privacy)
      await authResult.supabase
        .from('web_searches')
        .insert({
          user_id: authResult.profileId,
          query: params.query,
          search_type: params.searchType || params.specializedSearch || 'general',
          created_at: new Date().toISOString(),
        })
        .select()
        .single()
        .then(undefined, () => {})

      let searchResults
      if (params.specializedSearch === 'research') {
        searchResults = await searchDentalResearch(params.query)
      } else if (params.specializedSearch === 'nhs') {
        searchResults = await searchNHSInfo(params.query)
      } else if (params.specializedSearch === 'news') {
        searchResults = await searchDentalNews(params.query)
      } else {
        searchResults = await webSearch(params.query, {
          searchType: params.searchType,
          maxResults: params.maxResults,
        })
      }

      return NextResponse.json(searchResults)
    } catch (error) {
      if (error instanceof Error && error.message.includes('API key not configured')) {
        return NextResponse.json(
          { error: 'Search service not configured' },
          { status: 503 }
        )
      }
      return handleBoundaryError(error, 'web-search')
    }
  })
}

export async function GET() {
  return NextResponse.json({
    message: 'Web search API',
    endpoints: {
      search: 'POST /api/web-search',
      types: ['general', 'medical', 'news', 'academic'],
      specialized: ['research', 'nhs', 'news'],
    },
  })
}
