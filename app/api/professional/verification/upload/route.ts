import { NextRequest, NextResponse } from 'next/server'
import { randomUUID } from 'node:crypto'
import { ApiErrors, mapDatabaseError } from '@/lib/api-errors'
import { withAuth, withRateLimit, compose } from '@/lib/api-middleware'
import {
  PayloadTooLargeError,
  ClientClosedRequestError,
  readBoundedFormData,
} from '@/lib/primitives/api-boundary'
import {
  sanitizeContentDispositionFilename,
  validateMediaUpload,
} from '@/lib/primitives/sanitize'
import { SECURITY_LIMITS } from '@/lib/state/security-policy'
import { z } from 'zod'

const documentTypeSchema = z.enum([
  'gdc_certificate',
  'id_verification',
  'practice_proof',
  'other',
])

const uploadHandler = compose(
  withRateLimit(60000, 10),
  withAuth
)(async (request: NextRequest, context) => {
  const { userId, supabase } = context

  let formData: FormData
  try {
    formData = await readBoundedFormData(
      request,
      SECURITY_LIMITS.mediaUploadBytes + 1024 * 64
    )
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return ApiErrors.fileTooLarge('10MB', context.requestId)
    }
    if (error instanceof ClientClosedRequestError) {
      return NextResponse.json({ error: 'Request aborted by client' }, { status: 499 })
    }
    return ApiErrors.invalidInput('Invalid form data', undefined, context.requestId)
  }

  const file = formData.get('file')
  const documentTypeRaw = (formData.get('document_type') as string) || 'gdc_certificate'

  if (!(file instanceof File)) {
    return ApiErrors.missingField('file', context.requestId)
  }

  const documentTypeResult = documentTypeSchema.safeParse(documentTypeRaw)
  if (!documentTypeResult.success) {
    return ApiErrors.invalidInput('Invalid document type', {
      field: 'document_type',
      allowed: ['gdc_certificate', 'id_verification', 'practice_proof', 'other'],
    }, context.requestId)
  }
  const documentType = documentTypeResult.data

  if (file.size > SECURITY_LIMITS.mediaUploadBytes) {
    return ApiErrors.fileTooLarge('10MB', context.requestId)
  }

  let buffer: Uint8Array
  try {
    buffer = new Uint8Array(await file.arrayBuffer())
  } catch (error) {
    return ApiErrors.internal(error, 'file processing', context.requestId)
  }

  const validation = validateMediaUpload({
    bytes: buffer,
    declaredMime: file.type,
    originalName: file.name,
    maxBytes: SECURITY_LIMITS.mediaUploadBytes,
    verificationOnly: true,
  })

  if (!validation.valid) {
    if (validation.status === 413) {
      return ApiErrors.fileTooLarge('10MB', context.requestId)
    }
    return ApiErrors.invalidFile(validation.reason, context.requestId)
  }

  const { data: verification, error: verificationError } = await supabase
    .from('professional_verifications')
    .select('*')
    .eq('user_id', userId)
    .eq('verification_status', 'pending')
    .single()

  if (verificationError) {
    if (verificationError.code === 'PGRST116') {
      return ApiErrors.notFound('Pending verification. Please submit verification details first', undefined, context.requestId)
    }
    return mapDatabaseError(verificationError, 'lookup_verification', context.requestId)
  }

  const fileId = randomUUID()
  const storagePath = `${userId}/${verification.id}/${fileId}${validation.canonicalExtension}`
  const safeDisplayName = sanitizeContentDispositionFilename(file.name)

  const { error: uploadError } = await supabase.storage
    .from('verification-documents')
    .upload(storagePath, buffer, {
      contentType: validation.mime,
      upsert: false,
    })

  if (uploadError) {
    console.error('[Upload] Storage error:', uploadError.message)
    return ApiErrors.internal(uploadError, 'file upload', context.requestId)
  }

  const { data: { publicUrl } } = supabase.storage
    .from('verification-documents')
    .getPublicUrl(storagePath)

  const { data: document, error: docError } = await supabase
    .from('verification_documents')
    .insert({
      verification_id: verification.id,
      document_type: documentType,
      file_name: safeDisplayName,
      file_url: publicUrl,
      file_size: buffer.byteLength,
      mime_type: validation.mime,
    })
    .select()
    .single()

  if (docError) {
    console.error('[Upload] Document record error:', docError.message)
    await supabase.storage
      .from('verification-documents')
      .remove([storagePath])
      .catch(() => {})
    return mapDatabaseError(docError, 'insert_document', context.requestId)
  }

  await supabase
    .rpc('log_verification_activity', {
      p_verification_id: verification.id,
      p_action: 'document_uploaded',
      p_details: {
        document_type: documentType,
        file_name: safeDisplayName,
        file_size: buffer.byteLength,
      },
    })
    .then(undefined, () => {})

  return NextResponse.json({
    document,
    message: 'Document uploaded successfully',
    requestId: context.requestId,
  })
})

export const POST = uploadHandler
