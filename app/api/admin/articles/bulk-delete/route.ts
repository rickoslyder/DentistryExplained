import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { logActivity, ActivityMetadata } from '@/lib/activity-logger'

// Schema for bulk delete
const bulkDeleteSchema = z.object({
  ids: z.array(z.string().uuid()).min(1, "At least one ID is required"),
})

// POST /api/admin/articles/bulk-delete - Delete multiple articles
export async function POST(request: NextRequest) {
  const _adminGuard = await requireAdminAction('delete_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const supabase = _adminGuard.supabase

    // Parse and validate request body
    const body = await readBoundedJson(request)
    const { ids } = bulkDeleteSchema.parse(body)

    // Get article titles before deletion for logging
    const { data: articles } = await supabase
      .from('articles')
      .select('id, title')
      .in('id', ids)

    // Delete articles
    const { error } = await supabase
      .from('articles')
      .delete()
      .in('id', ids)
    
    if (error) throw error

    // Log the bulk deletion
    await logActivity({
      userId: _adminGuard.profileId,
      action: 'bulk_delete',
      resourceType: 'article',
      resourceId: ids.join(','),
      resourceName: `${ids.length} articles`,
      metadata: ActivityMetadata.bulkDelete(ids.length, 'article') 
    })

    return NextResponse.json({ 
      success: true, 
      message: `${ids.length} articles deleted successfully`,
      deletedCount: articles?.length ?? ids.length,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-articles-bulk-delete')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}
