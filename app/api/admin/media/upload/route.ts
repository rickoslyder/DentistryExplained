import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedFormData,
} from '@/lib/primitives/api-boundary'
import {
  sanitizeContentDispositionFilename,
  validateMediaUpload,
} from '@/lib/primitives/sanitize'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'
import { logActivity, ActivityMetadata } from '@/lib/activity-logger'

// POST /api/admin/media/upload - Upload media file with magic-byte verification
export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_media')
    if (!guard.ok) return guard.response

    const formData = await readBoundedFormData(
      request,
      SECURITY_LIMITS.mediaUploadBytes + 1024 * 64
    )
    const file = formData.get('file')

    if (!(file instanceof File)) {
      return NextResponse.json({ error: 'No file provided' }, { status: 400 })
    }

    if (file.size > SECURITY_LIMITS.mediaUploadBytes) {
      return NextResponse.json(
        { error: 'File too large. Maximum size is 10MB' },
        { status: 413 }
      )
    }

    const buffer = new Uint8Array(await file.arrayBuffer())
    const validation = validateMediaUpload({
      bytes: buffer,
      declaredMime: file.type,
      originalName: file.name,
      maxBytes: SECURITY_LIMITS.mediaUploadBytes,
    })

    if (!validation.valid) {
      return NextResponse.json(
        { error: validation.reason },
        { status: validation.status }
      )
    }

    // Always derive extension from verified canonical MIME (never trust client filename extension)
    const fileName = `${randomUUID()}${validation.canonicalExtension}`
    const safeOriginalName = sanitizeContentDispositionFilename(file.name)

    const { error: uploadError } = await guard.supabase.storage
      .from('media')
      .upload(fileName, buffer, {
        contentType: validation.mime,
        upsert: false,
        metadata: {
          originalName: safeOriginalName,
          uploadedBy: guard.clerkUserId,
          mimetype: validation.mime,
          size: buffer.byteLength,
        },
      })

    if (uploadError) {
      console.error('Upload error:', uploadError.message)
      return NextResponse.json(
        { error: 'Failed to upload file' },
        { status: 500 }
      )
    }

    const { data: { publicUrl } } = guard.supabase.storage
      .from('media')
      .getPublicUrl(fileName)

    await logActivity({
      userId: guard.profileId,
      action: 'upload',
      resourceType: 'media',
      resourceId: fileName,
      resourceName: safeOriginalName,
      metadata: ActivityMetadata.fileUpload(safeOriginalName, buffer.byteLength, validation.mime),
    }).catch(() => {})

    return NextResponse.json({
      fileName,
      url: publicUrl,
      type: validation.mime,
      size: buffer.byteLength,
      message: 'File uploaded successfully',
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-media-upload')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
