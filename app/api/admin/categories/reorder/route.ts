import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

// Schema for reordering
const reorderSchema = z.object({
  updates: z.array(z.object({
    id: z.string().uuid(),
    display_order: z.number(),
  })),
})

// POST /api/admin/categories/reorder - Reorder categories
export async function POST(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Parse and validate request body
    const body = await readBoundedJson(request)
    const { updates } = reorderSchema.parse(body)

    // Update each category's display order
    for (const update of updates) {
      const { error } = await supabase
        .from('categories')
        .update({ display_order: update.display_order })
        .eq('id', update.id)
      
      if (error) throw error
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'admin-categories-reorder')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}
