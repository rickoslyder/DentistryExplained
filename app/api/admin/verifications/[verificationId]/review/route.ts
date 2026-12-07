import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import {
  canRoleReviewVerification,
  normalizeVerificationStatus,
  toDatabaseVerificationStatus,
} from '@/lib/state/workflows'
import { sendVerificationApprovedEmail, sendVerificationRejectedEmail } from '@/lib/email/verification-emails'

const reviewSchema = z.object({
  action: z.enum(['approve', 'reject', 'revoke']),
  rejection_reason: z.string().max(1000).optional(),
  expiry_date: z.string().max(64).optional(),
})

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ verificationId: string }> }
) {
  try {
    const guard = await requireAdminAction('review_verifications')
    if (!guard.ok) return guard.response

    const rawBody = await readBoundedJson(req)
    const validatedData = reviewSchema.parse(rawBody)
    const { verificationId } = await Promise.resolve(params)

    const { data: verification, error: verificationError } = await guard.supabase
      .from('professional_verifications')
      .select(`
        *,
        user_profiles!professional_verifications_user_id_fkey(
          email,
          name
        )
      `)
      .eq('id', verificationId)
      .single()

    if (!verification || verificationError) {
      return NextResponse.json({ error: 'Verification not found' }, { status: 404 })
    }

    const currentStatus = normalizeVerificationStatus(verification.verification_status)
    const targetStatus =
      validatedData.action === 'approve'
        ? 'approved'
        : validatedData.action === 'reject'
          ? 'rejected'
          : 'revoked'

    if (!currentStatus || !canRoleReviewVerification(guard.role, currentStatus, targetStatus)) {
      return NextResponse.json(
        { error: `Illegal verification transition from '${verification.verification_status}' to '${targetStatus}'` },
        { status: 409 }
      )
    }

    const dbNextStatus = toDatabaseVerificationStatus(targetStatus)
    const updateData: Record<string, unknown> = {
      verified_by: guard.clerkUserId,
      verification_date: new Date().toISOString(),
      verification_status: dbNextStatus,
    }

    if (targetStatus === 'approved' && validatedData.expiry_date) {
      updateData.expiry_date = validatedData.expiry_date
    } else if (targetStatus === 'rejected') {
      updateData.rejection_reason = validatedData.rejection_reason || 'Verification rejected by admin'
    } else if (targetStatus === 'revoked') {
      updateData.rejection_reason = validatedData.rejection_reason || 'Verification revoked by admin'
    }

    // Atomic compare-and-swap precondition prevents conflicting double-review races
    const { data: updatedVerification, error: updateError } = await guard.supabase
      .from('professional_verifications')
      .update(updateData)
      .eq('id', verificationId)
      .eq('verification_status', verification.verification_status)
      .select()
      .single()

    if (updateError || !updatedVerification) {
      return NextResponse.json(
        { error: 'Verification was already reviewed concurrently' },
        { status: 409 }
      )
    }

    if (targetStatus === 'approved') {
      await guard.supabase
        .from('profiles')
        .update({ user_type: 'professional', updated_at: new Date().toISOString() })
        .eq('id', verification.user_id)
    } else if (targetStatus === 'revoked') {
      await guard.supabase
        .from('profiles')
        .update({ user_type: 'patient', updated_at: new Date().toISOString() })
        .eq('id', verification.user_id)
    }

    await guard.supabase
      .rpc('log_verification_activity', {
        p_verification_id: verificationId,
        p_action: targetStatus,
        p_details: {
          reviewed_by: guard.clerkUserId,
          rejection_reason: validatedData.rejection_reason,
          expiry_date: validatedData.expiry_date,
        },
      })
      .then(undefined, () => {})

    const userEmail = (verification as any).user_profiles?.email
    const userName = (verification as any).user_profiles?.name || verification.full_name
    if (userEmail) {
      if (targetStatus === 'approved') {
        await sendVerificationApprovedEmail({
          to: userEmail,
          name: userName,
          gdcNumber: verification.gdc_number,
          expiryDate: validatedData.expiry_date,
        }).catch(() => {})
      } else if (targetStatus === 'rejected') {
        await sendVerificationRejectedEmail({
          to: userEmail,
          name: userName,
          gdcNumber: verification.gdc_number,
          rejectionReason: validatedData.rejection_reason || 'Please check your submission details and try again.',
        }).catch(() => {})
      }
    }

    return NextResponse.json({
      verification: updatedVerification,
      message: `Verification ${targetStatus} successfully`,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-verification-review')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
