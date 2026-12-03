'use server'

import { auth, clerkClient } from '@clerk/nextjs/server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { createServerSupabaseClient } from '@/lib/supabase-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { logActivity, ActivityMetadata } from '@/lib/activity-logger'
import {
  canGrantRole,
  canUserSelfUpdateField,
  isPrivilegedMetadataField,
} from '@/lib/state/rbac'
import type { SelfUpdatableMetadataField } from '@/lib/state/rbac'

const selfMetadataSchema = z.object({
  onboardingCompleted: z.boolean().optional(),
  interests: z.array(z.string().max(100)).max(25).optional(),
  location: z.string().max(120).optional(),
  practiceType: z.string().max(100).optional(),
  specializations: z.array(z.string().max(100)).max(25).optional(),
})

const clerkUserIdSchema = z.string().min(5).max(128).regex(/^user_[a-zA-Z0-9]+$/)

/**
 * Self-service metadata update for authenticated users.
 * Strictly enforces SELF_UPDATABLE_METADATA_FIELDS and rejects any privileged
 * field (role, userType, verificationStatus, gdcNumber) to prevent privilege escalation.
 */
export async function updateUserMetadata(metadata: Record<string, unknown>) {
  try {
    const { userId } = await auth()
    if (!userId) {
      return { success: false, error: 'Unauthorized' }
    }

    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
      return { success: false, error: 'Invalid metadata payload' }
    }

    // Explicitly reject any attempt to mutate privileged fields via self-service action
    for (const key of Object.keys(metadata)) {
      if (isPrivilegedMetadataField(key) || !canUserSelfUpdateField(key)) {
        return {
          success: false,
          error: `Field '${key}' cannot be modified via self-service metadata update`,
        }
      }
    }

    const filtered: Partial<Record<SelfUpdatableMetadataField, unknown>> = {}
    for (const key of Object.keys(metadata)) {
      if (canUserSelfUpdateField(key)) {
        filtered[key] = metadata[key]
      }
    }

    const parsed = selfMetadataSchema.safeParse(filtered)
    if (!parsed.success) {
      return { success: false, error: 'Invalid metadata values' }
    }

    const client = await clerkClient()
    const existing = await client.users.getUser(userId)
    const existingPublic = { ...((existing.publicMetadata || {}) as Record<string, unknown>) }

    // Fetch authoritative Supabase profile so stale Clerk publicMetadata.role can NEVER be preserved/re-emitted
    const db = supabaseAdmin || (await createServerSupabaseClient())
    const { data: authoritativeProfile, error: profileError } = await db
      .from('profiles')
      .select('role, user_type')
      .eq('clerk_id', userId)
      .single()

    if (profileError || !authoritativeProfile) {
      return { success: false, error: 'Authoritative user profile not found' }
    }

    // Remove any potentially stale privileged keys from existingPublic before re-attaching authoritative values
    delete existingPublic.role
    delete existingPublic.userType

    await client.users.updateUserMetadata(userId, {
      publicMetadata: {
        ...existingPublic,
        ...parsed.data,
        role: authoritativeProfile.role || 'user',
        userType: authoritativeProfile.user_type || 'patient',
      },
    })

    revalidatePath('/dashboard')
    revalidatePath('/')

    return { success: true }
  } catch (error) {
    console.error('Error updating user metadata:', error instanceof Error ? error.message : 'Unknown error')
    return {
      success: false,
      error: 'Failed to update metadata',
    }
  }
}

/**
 * Admin-only Server Action to grant admin access to a target Clerk user.
 * Fail-closed: verifies caller Clerk session + canonical Supabase admin role via requireAdminAction.
 */
export async function grantAdminAccess(clerkUserId: string) {
  try {
    const guard = await requireAdminAction('grant_admin_access')
    if (!guard.ok) {
      return { success: false, error: 'Admin access required' }
    }

    const idCheck = clerkUserIdSchema.safeParse(clerkUserId)
    if (!idCheck.success) {
      return { success: false, error: 'Invalid target Clerk user ID' }
    }

    const targetClerkId = idCheck.data
    const isSelf = targetClerkId === guard.clerkUserId
    if (!canGrantRole(guard.role, 'admin', isSelf)) {
      return { success: false, error: 'Role change denied by policy' }
    }

    const { data: targetProfile, error: lookupError } = await guard.supabase
      .from('profiles')
      .select('id, clerk_id, role, user_type')
      .eq('clerk_id', targetClerkId)
      .single()

    if (lookupError || !targetProfile) {
      return { success: false, error: 'Target user profile not found' }
    }

    const client = await clerkClient()
    const existingClerkUser = await client.users.getUser(targetClerkId)
    const existingPublic = (existingClerkUser.publicMetadata || {}) as Record<string, unknown>

    await client.users.updateUserMetadata(targetClerkId, {
      publicMetadata: {
        ...existingPublic,
        userType: 'professional',
        role: 'admin',
      },
    })

    const { error: updateError } = await guard.supabase
      .from('profiles')
      .update({
        role: 'admin',
        user_type: 'professional',
        updated_at: new Date().toISOString(),
      })
      .eq('clerk_id', targetClerkId)

    if (updateError) {
      // Roll back Clerk metadata on DB failure
      await client.users.updateUserMetadata(targetClerkId, {
        publicMetadata: {
          ...existingPublic,
          userType: targetProfile.user_type || 'patient',
          role: targetProfile.role || 'user',
        },
      }).catch(() => {})
      return { success: false, error: 'Failed to update user role' }
    }

    await logActivity({
      userId: guard.profileId,
      action: 'role_change',
      resourceType: 'user',
      resourceId: targetProfile.id,
      resourceName: targetClerkId,
      metadata: ActivityMetadata.roleChange(targetProfile.role || 'user', 'admin'),
    }).catch(() => {})

    revalidatePath('/admin/users')
    return { success: true }
  } catch (error) {
    console.error('Error granting admin access:', error instanceof Error ? error.message : 'Unknown error')
    return {
      success: false,
      error: 'Failed to grant admin access',
    }
  }
}
