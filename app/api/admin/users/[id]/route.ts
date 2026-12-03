import { NextRequest, NextResponse } from 'next/server'
import { clerkClient } from '@clerk/nextjs/server'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import {
  ASSIGNABLE_USER_ROLES,
  canGrantRole,
  normalizeRole,
} from '@/lib/state/rbac'
import {
  canRoleReviewVerification,
  normalizeVerificationStatus,
  toDatabaseVerificationStatus,
} from '@/lib/state/workflows'

const updateUserSchema = z.object({
  user_type: z.enum(['patient', 'professional']).optional(),
  role: z.enum(ASSIGNABLE_USER_ROLES).optional(),
  practice_name: z.string().max(200).optional(),
  practice_address: z.string().max(400).optional(),
  practice_phone: z.string().max(50).optional(),
  practice_website: z.string().max(500).optional(),
  practice_email: z.string().email().max(254).optional(),
  verification_status: z.enum(['pending', 'verified', 'approved', 'rejected', 'revoked', 'expired']).optional(),
  gdc_number: z.string().max(64).optional(),
})

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_users')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const body = await readBoundedJson(request)
    const validatedData = updateUserSchema.parse(body)

    const { data: targetUser } = await guard.supabase
      .from('profiles')
      .select('id, clerk_id, role, user_type')
      .eq('id', id)
      .single()

    if (!targetUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    if (validatedData.role !== undefined) {
      const isSelf = targetUser.clerk_id === guard.clerkUserId
      const targetCanonical = normalizeRole(
        validatedData.role,
        validatedData.user_type || targetUser.user_type
      )
      if (!canGrantRole(guard.role, targetCanonical, isSelf)) {
        return NextResponse.json(
          { error: isSelf ? 'You cannot demote yourself' : 'Role change denied by policy' },
          { status: 400 }
        )
      }
    }

    // Pre-validate verification status transition against canonical Layer-0 state machine BEFORE any mutation
    let existingVerification: { id: string; verification_status: string } | null = null
    let nextDbVerificationStatus: 'pending' | 'verified' | 'rejected' | 'expired' | undefined
    if (
      validatedData.user_type === 'professional' ||
      validatedData.verification_status !== undefined ||
      validatedData.gdc_number !== undefined
    ) {
      const { data: verifRow } = await guard.supabase
        .from('professional_verifications')
        .select('id, verification_status')
        .eq('user_id', id)
        .single()
      existingVerification = verifRow || null

      if (validatedData.verification_status !== undefined) {
        const targetVerifCanonical = normalizeVerificationStatus(validatedData.verification_status)
        if (!targetVerifCanonical) {
          return NextResponse.json(
            { error: 'Invalid verification status' },
            { status: 400 }
          )
        }

        if (existingVerification) {
          const currentVerifCanonical = normalizeVerificationStatus(
            existingVerification.verification_status
          )
          if (!currentVerifCanonical) {
            return NextResponse.json(
              { error: 'Existing verification has unrecognized status' },
              { status: 409 }
            )
          }
          if (
            targetVerifCanonical !== currentVerifCanonical &&
            !canRoleReviewVerification(guard.role, currentVerifCanonical, targetVerifCanonical)
          ) {
            return NextResponse.json(
              {
                error: `Illegal verification status transition from '${currentVerifCanonical}' to '${targetVerifCanonical}'`,
              },
              { status: 409 }
            )
          }
        } else if (targetVerifCanonical !== 'pending') {
          return NextResponse.json(
            { error: 'New verification records must start in pending status' },
            { status: 409 }
          )
        }

        nextDbVerificationStatus = toDatabaseVerificationStatus(targetVerifCanonical)
      }
    }

    const profileUpdates: Record<string, unknown> = {}
    if (validatedData.user_type !== undefined) profileUpdates.user_type = validatedData.user_type
    if (validatedData.role !== undefined) profileUpdates.role = validatedData.role

    if (Object.keys(profileUpdates).length > 0) {
      const nextRole = validatedData.role ?? targetUser.role ?? 'user'
      const nextUserType = validatedData.user_type ?? targetUser.user_type ?? 'patient'
      const originalRole = targetUser.role ?? 'user'
      const originalUserType = targetUser.user_type ?? 'patient'

      // Synchronize role/userType to Clerk publicMetadata BEFORE updating Supabase (fail closed)
      const client = await clerkClient()
      let existingPublic: Record<string, unknown> = {}
      if (targetUser.clerk_id) {
        try {
          const existingClerkUser = await client.users.getUser(targetUser.clerk_id)
          existingPublic = (existingClerkUser.publicMetadata || {}) as Record<string, unknown>
          await client.users.updateUserMetadata(targetUser.clerk_id, {
            publicMetadata: {
              ...existingPublic,
              role: nextRole,
              userType: nextUserType,
            },
          })
        } catch (clerkError) {
          console.error(
            'Error synchronizing user update to Clerk:',
            clerkError instanceof Error ? clerkError.message : 'Unknown error'
          )
          return NextResponse.json(
            { error: 'Failed to synchronize role with identity provider' },
            { status: 500 }
          )
        }
      }

      const { error: profileError } = await guard.supabase
        .from('profiles')
        .update({
          ...profileUpdates,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)

      if (profileError) {
        if (targetUser.clerk_id) {
          await client.users
            .updateUserMetadata(targetUser.clerk_id, {
              publicMetadata: {
                ...existingPublic,
                role: originalRole,
                userType: originalUserType,
              },
            })
            .catch(() => {})
        }
        return NextResponse.json({ error: 'Failed to update profile' }, { status: 500 })
      }
    }

    if (
      validatedData.user_type === 'professional' ||
      validatedData.verification_status !== undefined ||
      validatedData.gdc_number !== undefined
    ) {
      const verificationData: Record<string, unknown> = {}
      if (validatedData.practice_name !== undefined) verificationData.practice_name = validatedData.practice_name
      if (validatedData.practice_address !== undefined) verificationData.practice_address = validatedData.practice_address
      if (validatedData.practice_phone !== undefined) verificationData.practice_phone = validatedData.practice_phone
      if (validatedData.practice_website !== undefined) verificationData.practice_website = validatedData.practice_website
      if (validatedData.practice_email !== undefined) verificationData.practice_email = validatedData.practice_email
      if (validatedData.gdc_number !== undefined) verificationData.gdc_number = validatedData.gdc_number
      if (nextDbVerificationStatus !== undefined) {
        verificationData.verification_status = nextDbVerificationStatus
        if (nextDbVerificationStatus === 'verified') {
          verificationData.verified_at = new Date().toISOString()
          verificationData.verified_by = guard.clerkUserId
        }
      }

      if (Object.keys(verificationData).length > 0) {
        if (existingVerification) {
          // Atomic CAS precondition on verification_status prevents concurrent double-review / terminal escapes
          const { data: casUpdated, error: verificationError } = await guard.supabase
            .from('professional_verifications')
            .update({
              ...verificationData,
              updated_at: new Date().toISOString(),
            })
            .eq('id', existingVerification.id)
            .eq('verification_status', existingVerification.verification_status)
            .select('id')
            .maybeSingle()

          if (verificationError) {
            return NextResponse.json({ error: 'Failed to update verification' }, { status: 500 })
          }
          if (!casUpdated) {
            return NextResponse.json(
              { error: 'Verification status changed concurrently; reload and retry' },
              { status: 409 }
            )
          }
        } else {
          const { error: verificationError } = await guard.supabase
            .from('professional_verifications')
            .insert({
              user_id: id,
              ...verificationData,
              verification_status: nextDbVerificationStatus ?? 'pending',
              full_name: validatedData.practice_name || 'Professional User',
            })

          if (verificationError) {
            return NextResponse.json({ error: 'Failed to create verification' }, { status: 500 })
          }
        }
      }
    }

    await guard.supabase
      .rpc('log_admin_action', {
        action_type: 'update_user',
        target_id: id,
        details: validatedData,
      })
      .then(undefined, () => {})

    return NextResponse.json({
      success: true,
      message: 'User updated successfully',
      updates: validatedData,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-user-update')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['PATCH', 'OPTIONS'])
}
