/**
 * Single-Owner Fail-Closed Authentication & RBAC Guard Primitive.
 * Enforces Clerk authentication + canonical Supabase profile role lookup
 * against lib/state/rbac.ts across all admin routes, analytics routes, and server actions.
 */

import { NextResponse } from 'next/server'
import { redirect } from 'next/navigation'
import { auth } from '@clerk/nextjs/server'
import { createServerSupabaseClient } from '@/lib/supabase-auth'
import { supabaseAdmin } from '@/lib/supabase'
import {
  canRolePerform,
  normalizeRole,
} from '@/lib/state/rbac'
import type { AdminAction, CanonicalRole } from '@/lib/state/rbac'
import { createErrorResponse } from './api-boundary'

export interface VerifiedActorProfile {
  id: string
  clerk_id: string
  email: string
  role: string | null
  user_type: string | null
  first_name?: string | null
  last_name?: string | null
}

export interface AuthGuardSuccess {
  ok: true
  clerkUserId: string
  profileId: string
  role: CanonicalRole
  profile: VerifiedActorProfile
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>
}

export interface AuthGuardFailure {
  ok: false
  status: 401 | 403 | 503
  response: NextResponse
}

export type AuthGuardResult = AuthGuardSuccess | AuthGuardFailure

/**
 * Pure, testable role-enforcement evaluator backed by canonical lib/state/rbac.ts.
 */
export function evaluateAdminAccess(
  clerkUserId: string | null | undefined,
  profile: Pick<VerifiedActorProfile, 'role' | 'user_type'> | null | undefined,
  action: AdminAction
): { allowed: true; role: CanonicalRole } | { allowed: false; status: 401 | 403; reason: string } {
  if (!clerkUserId) {
    return { allowed: false, status: 401, reason: 'Unauthorized' }
  }
  if (!profile) {
    return { allowed: false, status: 403, reason: 'Access denied' }
  }
  const role = normalizeRole(profile.role, profile.user_type)
  if (!canRolePerform(role, action)) {
    return { allowed: false, status: 403, reason: 'Insufficient permissions' }
  }
  return { allowed: true, role }
}

async function fetchCanonicalProfile(
  clerkUserId: string,
  supabase: Awaited<ReturnType<typeof createServerSupabaseClient>>
): Promise<VerifiedActorProfile | null> {
  // Prefer supabaseAdmin for authoritative role lookup so RLS cannot hide or alter results;
  // fall back to authenticated server client if service role is unavailable.
  const client = supabaseAdmin || supabase
  const { data, error } = await client
    .from('profiles')
    .select('id, clerk_id, email, role, user_type, first_name, last_name')
    .eq('clerk_id', clerkUserId)
    .single()

  if (error || !data) {
    return null
  }

  return data as VerifiedActorProfile
}

/**
 * Requires a valid Clerk session and an existing canonical Supabase profile.
 * Fails closed on any auth or database lookup error.
 */
export async function requireAuthenticated(requestId?: string): Promise<AuthGuardResult> {
  try {
    const { userId } = await auth()
    if (!userId) {
      return {
        ok: false,
        status: 401,
        response: createErrorResponse('UNAUTHORIZED', 'Unauthorized', undefined, requestId),
      }
    }

    const supabase = await createServerSupabaseClient()
    const profile = await fetchCanonicalProfile(userId, supabase)
    if (!profile) {
      return {
        ok: false,
        status: 403,
        response: createErrorResponse('FORBIDDEN', 'User profile not found', undefined, requestId),
      }
    }

    const role = normalizeRole(profile.role, profile.user_type)
    return {
      ok: true,
      clerkUserId: userId,
      profileId: profile.id,
      role,
      profile,
      supabase,
    }
  } catch (error) {
    console.error('[AuthGuard] Authentication failure:', error instanceof Error ? error.message : 'Unknown error')
    return {
      ok: false,
      status: 503,
      response: createErrorResponse('SERVICE_UNAVAILABLE', 'Authentication service unavailable', undefined, requestId),
    }
  }
}

/**
 * Single-owner fail-closed RBAC guard for ALL admin API routes.
 * Verifies Clerk authentication, resolves canonical Supabase profile, and enforces
 * `canRolePerform(role, action)` from `lib/state/rbac.ts`.
 */
export async function requireAdminAction(
  action: AdminAction,
  requestId?: string
): Promise<AuthGuardResult> {
  const authed = await requireAuthenticated(requestId)
  if (!authed.ok) {
    return authed
  }

  const verdict = evaluateAdminAccess(authed.clerkUserId, authed.profile, action)
  if (!verdict.allowed) {
    const code = verdict.status === 401 ? 'UNAUTHORIZED' : 'FORBIDDEN'
    return {
      ok: false,
      status: verdict.status,
      response: createErrorResponse(code, verdict.reason, undefined, requestId),
    }
  }

  return {
    ...authed,
    role: verdict.role,
  }
}

export async function requireAdmin(requestId?: string): Promise<AuthGuardResult> {
  return requireAdminAction('manage_settings', requestId)
}

export async function requireEditor(requestId?: string): Promise<AuthGuardResult> {
  return requireAdminAction('manage_articles', requestId)
}

export async function requireModerator(requestId?: string): Promise<AuthGuardResult> {
  return requireAdminAction('moderate_comments', requestId)
}

/**
 * Fail-closed RBAC guard for Server Component admin pages & layouts (`app/admin/**`).
 * Must be awaited BEFORE executing any Supabase queries or rendering sensitive UI.
 * Redirects unauthenticated users to `/sign-in` and unauthorized roles to `/access-denied`.
 */
export async function requireAdminPageAction(action: AdminAction): Promise<AuthGuardSuccess> {
  const guard = await requireAdminAction(action)
  if (!guard.ok) {
    if (guard.status === 401) {
      redirect('/sign-in')
    }
    redirect('/access-denied')
  }
  return guard
}
