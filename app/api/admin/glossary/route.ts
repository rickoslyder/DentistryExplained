import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiErrors } from '@/lib/api-errors'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { buildSafePostgrestIlikeOr } from '@/lib/primitives/sanitize'

const glossaryTermSchema = z.object({
  term: z.string().min(1).max(200),
  definition: z.string().min(1).max(5000),
  pronunciation: z.string().max(200).optional(),
  also_known_as: z.array(z.string().max(200)).max(20).optional(),
  related_terms: z.array(z.string().max(200)).max(20).optional(),
  category: z.string().max(100).optional(),
  difficulty: z.enum(['basic', 'advanced']).optional(),
  example: z.string().max(2000).optional(),
})

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    const searchParams = request.nextUrl.searchParams
    const search = searchParams.get('search')
    const category = searchParams.get('category')
    const difficulty = searchParams.get('difficulty')

    let query = guard.supabase
      .from('glossary_terms')
      .select('*')
      .order('term')

    const safeOr = buildSafePostgrestIlikeOr(['term', 'definition'], search)
    if (safeOr) {
      query = query.or(safeOr)
    }

    if (category) {
      query = query.eq('category', category)
    }

    if (difficulty && (difficulty === 'basic' || difficulty === 'advanced')) {
      query = query.eq('difficulty', difficulty)
    }

    const { data, error } = await query
    if (error) {
      return ApiErrors.fromDatabaseError(error, 'admin-glossary-list')
    }

    return NextResponse.json({ terms: data || [] })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-list')
  }
}

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validated = glossaryTermSchema.parse(body)

    const { data, error } = await guard.supabase
      .from('glossary_terms')
      .insert(validated)
      .select()
      .single()

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'admin-glossary-create')
    }

    return NextResponse.json({ term: data }, { status: 201 })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-create')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'POST', 'OPTIONS'])
}
