import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiErrors } from '@/lib/api-errors'
import { cacheInvalidator } from '@/lib/cache'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

const updateTermSchema = z.object({
  term: z.string().min(1).max(200).optional(),
  definition: z.string().min(1).max(5000).optional(),
  pronunciation: z.string().max(200).optional(),
  also_known_as: z.array(z.string().max(200)).max(20).optional(),
  related_terms: z.array(z.string().max(200)).max(20).optional(),
  category: z.string().max(100).optional(),
  difficulty: z.enum(['basic', 'advanced']).optional(),
  example: z.string().max(2000).optional(),
})

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const { data, error } = await guard.supabase
      .from('glossary_terms')
      .select('*')
      .eq('id', id)
      .single()

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'admin-glossary-get')
    }

    if (!data) {
      return NextResponse.json({ error: 'Term not found' }, { status: 404 })
    }

    return NextResponse.json({ term: data })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-get')
  }
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const body = await readBoundedJson(request)
    const validated = updateTermSchema.parse(body)

    const { data, error } = await guard.supabase
      .from('glossary_terms')
      .update(validated)
      .eq('id', id)
      .select()
      .single()

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'admin-glossary-update')
    }

    await cacheInvalidator.invalidateByTags(['glossary']).catch(() => {})
    return NextResponse.json({ term: data })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-update')
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const { error } = await guard.supabase
      .from('glossary_terms')
      .delete()
      .eq('id', id)

    if (error) {
      return ApiErrors.fromDatabaseError(error, 'admin-glossary-delete')
    }

    await cacheInvalidator.invalidateByTags(['glossary']).catch(() => {})
    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-delete')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'DELETE', 'PATCH', 'OPTIONS'])
}
