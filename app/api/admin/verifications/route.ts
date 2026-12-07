import { NextRequest, NextResponse } from 'next/server'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { buildSafePostgrestIlikeOr } from '@/lib/primitives/sanitize'

const ALLOWED_STATUS_FILTERS = new Set(['pending', 'verified', 'approved', 'rejected', 'expired', 'revoked'])

export async function GET(req: NextRequest) {
  try {
    const guard = await requireAdminAction('review_verifications')
    if (!guard.ok) return guard.response

    const searchParams = req.nextUrl.searchParams
    const status = searchParams.get('status')
    const search = searchParams.get('search')

    let query = guard.supabase
      .from('professional_verifications')
      .select(`
        *,
        user_profiles!professional_verifications_user_id_fkey(
          email,
          name
        )
      `)
      .order('created_at', { ascending: false })

    if (status && status !== 'all' && ALLOWED_STATUS_FILTERS.has(status)) {
      query = query.eq('verification_status', status)
    }

    const safeOr = buildSafePostgrestIlikeOr(['gdc_number', 'full_name', 'practice_name'], search)
    if (safeOr) {
      query = query.or(safeOr)
    }

    const { data: verifications, error } = await query

    if (error) {
      console.error('Error fetching verifications:', error.message)
      return NextResponse.json({ error: 'Failed to fetch verifications' }, { status: 500 })
    }

    const { data: statsData } = await guard.supabase
      .from('professional_verifications')
      .select('verification_status')

    const stats = {
      total: statsData?.length || 0,
      pending: statsData?.filter((v) => v.verification_status === 'pending').length || 0,
      verified: statsData?.filter((v) => v.verification_status === 'verified').length || 0,
      rejected: statsData?.filter((v) => v.verification_status === 'rejected').length || 0,
      expired: statsData?.filter((v) => v.verification_status === 'expired').length || 0,
    }

    return NextResponse.json({
      verifications: verifications || [],
      stats,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-verifications-list')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
