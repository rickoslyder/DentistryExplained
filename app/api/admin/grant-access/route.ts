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
import { logActivity, ActivityMetadata } from '@/lib/activity-logger'

const grantAccessSchema = z.object({
  email: z.string().email().max(254),
  role: z.enum(ASSIGNABLE_USER_ROLES).default('admin'),
})

export async function POST(req: NextRequest) {
  try {
    const guard = await requireAdminAction('grant_admin_access')
    if (!guard.ok) return guard.response

    const rawBody = await readBoundedJson(req)
    const { email, role } = grantAccessSchema.parse(rawBody)

    const { data: targetProfile, error: profileError } = await guard.supabase
      .from('profiles')
      .select('id, clerk_id, role, user_type')
      .eq('email', email)
      .single()

    if (profileError || !targetProfile) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const targetCanonicalRole = normalizeRole(role, targetProfile.user_type)
    const isSelf = targetProfile.clerk_id === guard.clerkUserId

    if (!canGrantRole(guard.role, targetCanonicalRole, isSelf)) {
      return NextResponse.json(
        { error: 'Role assignment denied by access control policy' },
        { status: 400 }
      )
    }

    const nextUserType = role === 'admin' || role === 'editor' ? 'professional' : (targetProfile.user_type || 'patient')
    const client = await clerkClient()
    let existingPublic: Record<string, unknown> = {}

    try {
      const existingClerkUser = await client.users.getUser(targetProfile.clerk_id)
      existingPublic = (existingClerkUser.publicMetadata || {}) as Record<string, unknown>
      await client.users.updateUserMetadata(targetProfile.clerk_id, {
        publicMetadata: {
          ...existingPublic,
          userType: nextUserType,
          role,
        },
      })
    } catch (clerkError) {
      console.error('Error updating Clerk metadata:', clerkError instanceof Error ? clerkError.message : 'Unknown error')
      return NextResponse.json({ error: 'Failed to update identity provider metadata' }, { status: 500 })
    }

    const { error: updateError } = await guard.supabase
      .from('profiles')
      .update({
        role,
        user_type: nextUserType,
        updated_at: new Date().toISOString(),
      })
      .eq('id', targetProfile.id)

    if (updateError) {
      console.error('Error updating Supabase profile:', updateError.message)
      await client.users.updateUserMetadata(targetProfile.clerk_id, {
        publicMetadata: {
          ...existingPublic,
          userType: targetProfile.user_type || 'patient',
          role: targetProfile.role || 'user',
        },
      }).catch(() => {})
      return NextResponse.json({ error: 'Failed to update profile' }, { status: 500 })
    }

    await logActivity({
      userId: guard.profileId,
      action: 'role_change',
      resourceType: 'user',
      resourceId: targetProfile.id,
      resourceName: email,
      metadata: ActivityMetadata.roleChange(targetProfile.role || 'user', role),
    }).catch(() => {})

    return NextResponse.json({
      success: true,
      message: `Successfully updated role to ${role}`,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-grant-access')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
