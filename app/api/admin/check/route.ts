import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(_req: NextRequest) {
  try {
    const guard = await requireAdminAction('read_dashboard')
    if (!guard.ok) return guard.response

    return NextResponse.json({
      isAdmin: true,
      role: guard.role,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-check')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
