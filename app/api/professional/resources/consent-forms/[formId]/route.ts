import { NextRequest, NextResponse } from 'next/server'
import { requireAuthenticated } from '@/lib/primitives/auth-guard'
import { handleBoundaryError } from '@/lib/primitives/api-boundary'
import { sanitizeContentDispositionFilename } from '@/lib/primitives/sanitize'
import {
  generateConsentFormPDF,
  isValidConsentFormId,
} from '@/lib/pdf/consent-forms'

export async function GET(
  _req: NextRequest,
  _routeContext: { params: Promise<{ formId: string }> }
) {
  try {
    const params = await _routeContext.params
    const authResult = await requireAuthenticated()
    if (!authResult.ok) return authResult.response

    // Validate formId against canonical allowlist (rejects prototype keys & arbitrary strings)
    if (!isValidConsentFormId(params.formId)) {
      return NextResponse.json({ error: 'Consent form template not found' }, { status: 404 })
    }

    // Verify user is professionally verified (match either Supabase profile ID or Clerk ID)
    const { data: verification } = await authResult.supabase
      .from('professional_verifications')
      .select('*')
      .in('user_id', [authResult.profileId, authResult.clerkUserId])
      .eq('verification_status', 'verified')
      .maybeSingle()

    if (!verification) {
      return NextResponse.json({ error: 'Professional verification required' }, { status: 403 })
    }

    const pdfBuffer = await generateConsentFormPDF(params.formId, {
      practiceName: verification.practice_name || 'Your Practice Name',
      practiceAddress: verification.practice_address || 'Your Practice Address',
      professionalName: verification.full_name,
      gdcNumber: verification.gdc_number,
    })

    const safeFileName = sanitizeContentDispositionFilename(`${params.formId}-consent-form.pdf`)

    return new NextResponse(pdfBuffer, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${safeFileName}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'consent-form-pdf')
  }
}
