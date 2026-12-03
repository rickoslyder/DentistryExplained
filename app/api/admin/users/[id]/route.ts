import { NextRequest, NextResponse } from 'next/server'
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

const updateUserSchema = z.object({
  user_type: z.enum(['patient', 'professional']).optional(),
  role: z.enum(ASSIGNABLE_USER_ROLES).optional(),
  practice_name: z.string().max(200).optional(),
  practice_address: z.string().max(400).optional(),
  practice_phone: z.string().max(50).optional(),
  practice_website: z.string().max(500).optional(),
  practice_email: z.string().email().max(254).optional(),
  verification_status: z.enum(['pending', 'verified', 'rejected']).optional(),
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

    if (validatedData.role !== undefined) {
      const { data: targetUser } = await guard.supabase
        .from('profiles')
        .select('clerk_id, user_type')
        .eq('id', id)
        .single()

      if (!targetUser) {
        return NextResponse.json({ error: 'User not found' }, { status: 404 })
      }

      const isSelf = targetUser.clerk_id === guard.clerkUserId
      const targetCanonical = normalizeRole(validatedData.role, validatedData.user_type || targetUser.user_type)
      if (!canGrantRole(guard.role, targetCanonical, isSelf)) {
        return NextResponse.json(
          { error: isSelf ? 'You cannot demote yourself' : 'Role change denied by policy' },
          { status: 400 }
        )
      }
    }

    const profileUpdates: Record<string, unknown> = {}
    if (validatedData.user_type !== undefined) profileUpdates.user_type = validatedData.user_type
    if (validatedData.role !== undefined) profileUpdates.role = validatedData.role

    if (Object.keys(profileUpdates).length > 0) {
      const { error: profileError } = await guard.supabase
        .from('profiles')
        .update(profileUpdates)
        .eq('id', id)

      if (profileError) {
        return NextResponse.json({ error: 'Failed to update profile' }, { status: 500 })
      }
    }

    if (validatedData.user_type === 'professional' || validatedData.verification_status || validatedData.gdc_number) {
      const { data: existingVerification } = await guard.supabase
        .from('professional_verifications')
        .select('id')
        .eq('user_id', id)
        .single()

      const verificationData: Record<string, unknown> = {}
      if (validatedData.practice_name !== undefined) verificationData.practice_name = validatedData.practice_name
      if (validatedData.practice_address !== undefined) verificationData.practice_address = validatedData.practice_address
      if (validatedData.practice_phone !== undefined) verificationData.practice_phone = validatedData.practice_phone
      if (validatedData.practice_website !== undefined) verificationData.practice_website = validatedData.practice_website
      if (validatedData.practice_email !== undefined) verificationData.practice_email = validatedData.practice_email
      if (validatedData.gdc_number !== undefined) verificationData.gdc_number = validatedData.gdc_number
      if (validatedData.verification_status !== undefined) {
        verificationData.verification_status = validatedData.verification_status
        if (validatedData.verification_status === 'verified') {
          verificationData.verified_at = new Date().toISOString()
          verificationData.verified_by = guard.clerkUserId
        }
      }

      if (Object.keys(verificationData).length > 0) {
        if (existingVerification) {
          const { error: verificationError } = await guard.supabase
            .from('professional_verifications')
            .update(verificationData)
            .eq('user_id', id)

          if (verificationError) {
            return NextResponse.json({ error: 'Failed to update verification' }, { status: 500 })
          }
        } else {
          const { error: verificationError } = await guard.supabase
            .from('professional_verifications')
            .insert({
              user_id: id,
              ...verificationData,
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
