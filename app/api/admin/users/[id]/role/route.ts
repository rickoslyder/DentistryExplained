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
import { logActivity, formatResourceName, ActivityMetadata } from '@/lib/activity-logger'

const updateRoleSchema = z.object({
  role: z.enum(ASSIGNABLE_USER_ROLES),
})

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const guard = await requireAdminAction('manage_users')
    if (!guard.ok) return guard.response

    const { id } = await Promise.resolve(params)
    const body = await readBoundedJson(request)
    const { role } = updateRoleSchema.parse(body)

    const { data: targetUser } = await guard.supabase
      .from('profiles')
      .select('clerk_id, role, user_type')
      .eq('id', id)
      .single()

    if (!targetUser) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 })
    }

    const isSelf = targetUser.clerk_id === guard.clerkUserId
    const targetCanonical = normalizeRole(role, targetUser.user_type)
    if (!canGrantRole(guard.role, targetCanonical, isSelf)) {
      return NextResponse.json(
        { error: isSelf ? 'You cannot demote yourself' : 'Role change denied by policy' },
        { status: 400 }
      )
    }

    const originalRole = targetUser.role || 'user'

    const { data: updatedUser, error } = await guard.supabase
      .from('profiles')
      .update({ role, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single()

    if (error) {
      return NextResponse.json({ error: 'Failed to update role' }, { status: 500 })
    }

    await logActivity({
      userId: guard.profileId,
      action: 'role_change',
      resourceType: 'user',
      resourceId: id,
      resourceName: formatResourceName('user', updatedUser),
      metadata: ActivityMetadata.roleChange(originalRole, role),
    }).catch(() => {})

    return NextResponse.json({ user: updatedUser })
  } catch (error) {
    return handleBoundaryError(error, 'admin-user-role-update')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['PUT', 'OPTIONS'])
}
