import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ verificationId: string }> }
) {
  try {
    const guard = await requireAdminAction('review_verifications')
    if (!guard.ok) return guard.response

    const { verificationId } = await Promise.resolve(params)

    const { data: documents, error } = await guard.supabase
      .from('verification_documents')
      .select('*')
      .eq('verification_id', verificationId)
      .order('uploaded_at', { ascending: false })

    if (error) {
      console.error('Error fetching documents:', error.message)
      return NextResponse.json({ error: 'Failed to fetch documents' }, { status: 500 })
    }

    return NextResponse.json({ documents: documents || [] })
  } catch (error) {
    return handleBoundaryError(error, 'admin-verification-documents')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
