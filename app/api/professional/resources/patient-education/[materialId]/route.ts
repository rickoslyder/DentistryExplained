import { NextRequest, NextResponse } from 'next/server'
import { requireAuthenticated } from '@/lib/primitives/auth-guard'
import { handleBoundaryError } from '@/lib/primitives/api-boundary'
import { sanitizeContentDispositionFilename } from '@/lib/primitives/sanitize'
import {
  generateEducationMaterialPDF,
  isValidEducationMaterialId,
} from '@/lib/pdf/education-materials'

export async function GET(
  req: NextRequest,
  _routeContext: { params: Promise<{ materialId: string }> }
) {
  try {
    const params = await _routeContext.params
    const authResult = await requireAuthenticated()
    if (!authResult.ok) return authResult.response

    if (authResult.profile.user_type !== 'professional' && authResult.role !== 'admin') {
      return NextResponse.json(
        { error: 'Professional account required' },
        { status: 403 }
      )
    }

    // Validate materialId against canonical allowlist (rejects prototype keys & header injection)
    if (!isValidEducationMaterialId(params.materialId)) {
      return NextResponse.json({ error: 'Education material template not found' }, { status: 404 })
    }

    const { searchParams } = new URL(req.url)
    const isPreview = searchParams.get('preview') === 'true'

    let practiceDetails = {
      practiceName: 'Preview Only',
      practiceAddress: 'Professional verification required for customization',
      practicePhone: '',
      practiceWebsite: '',
    }

    if (!isPreview) {
      const { data: verification } = await authResult.supabase
        .from('professional_verifications')
        .select('*')
        .eq('user_id', authResult.profileId)
        .eq('verification_status', 'verified')
        .maybeSingle()

      if (!verification) {
        return NextResponse.json({ error: 'Professional verification required' }, { status: 403 })
      }

      practiceDetails = {
        practiceName: verification.practice_name || 'Your Practice Name',
        practiceAddress: verification.practice_address || 'Your Practice Address',
        practicePhone: verification.practice_phone || '',
        practiceWebsite: verification.practice_website || '',
      }
    }

    const pdfBuffer = await generateEducationMaterialPDF(params.materialId, practiceDetails)
    const safeFileName = sanitizeContentDispositionFilename(
      isPreview
        ? `${params.materialId}-preview.pdf`
        : `${params.materialId}-patient-education.pdf`
    )

    return new NextResponse(pdfBuffer, {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': isPreview
          ? `inline; filename="${safeFileName}"`
          : `attachment; filename="${safeFileName}"`,
        'X-Content-Type-Options': 'nosniff',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'patient-education-pdf')
  }
}
