import { NextResponse } from 'next/server'
import { requireAdmin } from '@/lib/primitives/auth-guard'
import { isAdminPortalRole } from '@/lib/state/rbac'

/**
 * Auth diagnostic endpoint.
 * Fail-closed: disabled in production (404) and strictly admin-only in non-production.
 * Never exposes raw JWTs, secrets, or stack traces.
 */
export async function GET() {
  if (process.env.NODE_ENV === 'production') {
    return NextResponse.json({ error: 'Not found' }, { status: 404 })
  }

  const guard = await requireAdmin()
  if (!guard.ok) {
    return guard.response
  }

  return NextResponse.json({
    authenticated: true,
    role: guard.role,
    userType: guard.profile.user_type,
    adminPortalAllowed: isAdminPortalRole(guard.role),
  })
}
