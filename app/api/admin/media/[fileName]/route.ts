import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { validateSafeFileName } from '@/lib/primitives/sanitize'
import { logActivity } from '@/lib/activity-logger'

// DELETE /api/admin/media/[fileName] - Delete media file
export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ fileName: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_media')
    if (!guard.ok) return guard.response

    const resolvedParams = await Promise.resolve(params)
    const validation = validateSafeFileName(resolvedParams.fileName)
    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.reason },
        { status: 400 }
      )
    }

    const fileName = validation.fileName

    const { error } = await guard.supabase.storage
      .from('media')
      .remove([fileName])

    if (error) {
      console.error('Delete error:', error.message)
      return NextResponse.json(
        { error: 'Failed to delete file' },
        { status: 500 }
      )
    }

    await logActivity({
      userId: guard.profileId,
      action: 'delete',
      resourceType: 'media',
      resourceId: fileName,
      resourceName: fileName,
      metadata: {
        fileName,
      },
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      message: 'File deleted successfully',
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-media-delete')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['DELETE', 'OPTIONS'])
}
