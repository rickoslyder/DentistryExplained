import { NextRequest, NextResponse } from 'next/server'
import { requireAuthenticated } from '@/lib/primitives/auth-guard'
import { handleBoundaryError } from '@/lib/primitives/api-boundary'
import {
  sanitizeContentDispositionFilename,
  validateSafeFileName,
} from '@/lib/primitives/sanitize'
import { isAllowedVerificationMime } from '@/lib/state/security-policy'
import { supabaseAdmin } from '@/lib/supabase'

function extractSafeBucketPath(fileUrlOrKey: string, ownerUserId: string): string | null {
  if (typeof fileUrlOrKey !== 'string' || fileUrlOrKey.trim().length === 0) return null
  const trimmed = fileUrlOrKey.trim()

  let segments: string[]
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    try {
      const parsed = new URL(trimmed)
      segments = parsed.pathname.split('/').filter(Boolean)
    } catch {
      return null
    }
  } else {
    // Private storage object key format: <ownerUserId>/<verificationId>/<safeFileName>
    if (trimmed.includes('..') || trimmed.includes('\\')) return null
    segments = trimmed.split('/').filter(Boolean)
    if (segments.length !== 3) return null
  }

  if (segments.length < 3) return null
  const tail = segments.slice(-3)
  const [uid, verificationId, leaf] = tail
  if (uid !== ownerUserId) return null
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(verificationId)) return null
  const leafCheck = validateSafeFileName(leaf)
  if (!leafCheck.valid) return null
  return `${uid}/${verificationId}/${leafCheck.fileName}`
}

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  try {
    const authResult = await requireAuthenticated()
    if (!authResult.ok) return authResult.response

    const { documentId } = await Promise.resolve(params)

    const { data: document, error: docError } = await authResult.supabase
      .from('verification_documents')
      .select(`
        *,
        professional_verifications!inner(
          user_id
        )
      `)
      .eq('id', documentId)
      .single()

    if (!document || docError) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }

    const ownerId = (document as any).professional_verifications?.user_id
    if (ownerId !== authResult.clerkUserId && ownerId !== authResult.profileId && authResult.role !== 'admin') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    const bucketPath = extractSafeBucketPath(document.file_url, ownerId)
    if (!bucketPath) {
      return NextResponse.json({ error: 'Invalid document storage path' }, { status: 400 })
    }

    const storageClient = supabaseAdmin || authResult.supabase
    const { data: fileData, error: downloadError } = await storageClient.storage
      .from('verification-documents')
      .download(bucketPath)

    if (downloadError || !fileData) {
      return NextResponse.json({ error: 'Failed to download document' }, { status: 500 })
    }

    const buffer = Buffer.from(await fileData.arrayBuffer())
    const safeMime =
      document.mime_type && isAllowedVerificationMime(document.mime_type)
        ? document.mime_type
        : 'application/octet-stream'
    const safeName = sanitizeContentDispositionFilename(document.file_name || 'document')

    return new NextResponse(buffer, {
      headers: {
        'Content-Type': safeMime,
        'Content-Disposition': `attachment; filename="${safeName}"`,
        'Content-Length': buffer.length.toString(),
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'verification-document-download')
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ documentId: string }> }
) {
  try {
    const authResult = await requireAuthenticated()
    if (!authResult.ok) return authResult.response

    const { documentId } = await Promise.resolve(params)

    const { data: document, error: docError } = await authResult.supabase
      .from('verification_documents')
      .select(`
        *,
        professional_verifications!inner(
          user_id,
          verification_status
        )
      `)
      .eq('id', documentId)
      .single()

    if (!document || docError) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }

    const verification = (document as any).professional_verifications
    if (verification.user_id !== authResult.clerkUserId && verification.user_id !== authResult.profileId) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 })
    }

    if (verification.verification_status !== 'pending') {
      return NextResponse.json(
        { error: 'Cannot delete documents for non-pending verifications' },
        { status: 400 }
      )
    }

    const bucketPath = extractSafeBucketPath(document.file_url, verification.user_id)
    if (bucketPath) {
      await authResult.supabase.storage
        .from('verification-documents')
        .remove([bucketPath])
        .catch(() => {})
    }

    const { error: deleteError } = await authResult.supabase
      .from('verification_documents')
      .delete()
      .eq('id', documentId)

    if (deleteError) {
      return NextResponse.json({ error: 'Failed to delete document' }, { status: 500 })
    }

    await authResult.supabase
      .rpc('log_verification_activity', {
        p_verification_id: document.verification_id,
        p_action: 'document_deleted',
        p_details: {
          document_type: document.document_type,
          file_name: sanitizeContentDispositionFilename(document.file_name || 'document'),
        },
      })
      .then(undefined, () => {})

    return NextResponse.json({ success: true })
  } catch (error) {
    return handleBoundaryError(error, 'verification-document-delete')
  }
}
