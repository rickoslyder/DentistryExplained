import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { auth } from '@clerk/nextjs/server'
import { createServerSupabaseClient } from '@/lib/supabase-auth'

// GET /api/admin/articles/[id]/versions/[versionId] - Get specific version
export async function GET(
  request: NextRequest,
  _routeContext: { params: Promise<{ id: string; versionId: string }> }
) {
  const params = await _routeContext.params
  const _adminGuard = await requireAdminAction('manage_articles')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const { userId } = await auth()
    if (!userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
    }

    const supabase = await createServerSupabaseClient()
    
    // Check admin access
    const { data: profile } = await supabase
      .from('profiles')
      .select('role')
      .eq('clerk_id', userId)
      .single()
    
    if (!profile || !['admin', 'editor'].includes(profile.role || '')) {
      return NextResponse.json({ error: 'Access denied' }, { status: 403 })
    }

    // Get the specific version
    const { data: version, error } = await supabase
      .from('article_revisions')
      .select(`
        *,
        author:profiles!article_revisions_author_id_fkey (
          id,
          full_name,
          email,
          image_url
        ),
        category:categories (
          id,
          name,
          slug
        )
      `)
      .eq('id', params.versionId)
      .eq('article_id', params.id)
      .single()
    
    if (error || !version) {
      return NextResponse.json({ error: 'Version not found' }, { status: 404 })
    }

    return NextResponse.json({ version })
  } catch (error) {
    console.error('Get version error:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["GET","OPTIONS"])
}
