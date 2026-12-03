import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import {
  canApplyAutosave,
  normalizeArticleStatus,
} from '@/lib/state/workflows'

const autosaveSchema = z.object({
  articleId: z.string().uuid().optional().nullable(),
  expectedVersion: z.number().int().min(0).optional(),
  title: z.string().max(300).optional(),
  slug: z.string().max(300).optional(),
  content: z.string().max(500_000).optional(),
  excerpt: z.string().max(1000).optional(),
  seo_title: z.string().max(200).optional(),
  seo_description: z.string().max(500).optional(),
  category_id: z.string().uuid().optional().nullable(),
  tags: z.array(z.string().max(100)).max(50).optional(),
  featured: z.boolean().optional(),
  featured_image: z.string().max(2048).optional().nullable(),
  reading_time: z.number().min(0).max(1000).optional(),
  difficulty_level: z.string().max(50).optional(),
  metadata: z.record(z.unknown()).optional(),
})

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validatedData = autosaveSchema.parse(body)
    const { expectedVersion, articleId, ...draftFields } = validatedData

    if (articleId) {
      // Load authoritative article status + latest draft version for optimistic fencing
      const { data: articleRow } = await guard.supabase
        .from('articles')
        .select('id, status')
        .eq('id', articleId)
        .single()

      const currentStatus = normalizeArticleStatus(articleRow?.status) ?? 'draft'

      const { data: latestDraft } = await guard.supabase
        .from('article_drafts')
        .select('draft_version')
        .eq('article_id', articleId)
        .eq('user_id', guard.profileId)
        .order('draft_version', { ascending: false })
        .limit(1)
        .single()

      const currentVersion = latestDraft?.draft_version ?? 0
      const incomingBaseVersion = expectedVersion ?? currentVersion

      const decision = canApplyAutosave(currentStatus, currentVersion, incomingBaseVersion)
      if (!decision.allowed) {
        return NextResponse.json(
          {
            error: decision.reason || 'Autosave rejected by lifecycle/version policy',
            currentVersion,
            status: currentStatus,
          },
          { status: 409 }
        )
      }

      const { data: draft, error: draftError } = await guard.supabase
        .from('article_drafts')
        .insert({
          article_id: articleId,
          user_id: guard.profileId,
          draft_version: decision.nextVersion,
          is_auto_save: true,
          ...draftFields,
        })
        .select()
        .single()

      if (draftError) {
        console.error('Error creating draft:', draftError.message)
        return NextResponse.json({ error: 'Failed to save draft' }, { status: 500 })
      }

      await guard.supabase
        .rpc('cleanup_old_drafts', {
          p_article_id: articleId,
          p_user_id: guard.profileId,
        })
        .then(undefined, () => {})

      return NextResponse.json({
        success: true,
        draftId: draft.id,
        draftVersion: decision.nextVersion,
        targetLayer: decision.targetLayer,
        message: 'Draft saved automatically',
      })
    }

    // Standalone draft (no existing article row yet)
    const { data: draft, error: draftError } = await guard.supabase
      .from('article_drafts')
      .insert({
        user_id: guard.profileId,
        draft_version: 1,
        is_auto_save: true,
        ...draftFields,
      })
      .select()
      .single()

    if (draftError) {
      console.error('Error creating draft:', draftError.message)
      return NextResponse.json({ error: 'Failed to save draft' }, { status: 500 })
    }

    return NextResponse.json({
      success: true,
      draftId: draft.id,
      draftVersion: 1,
      targetLayer: 'draft_buffer',
      message: 'New draft created',
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-articles-autosave-post')
  }
}

export async function GET(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const articleId = request.nextUrl.searchParams.get('articleId')
    if (!articleId || !z.string().uuid().safeParse(articleId).success) {
      return NextResponse.json({ error: 'Valid Article ID required' }, { status: 400 })
    }

    const { data: draft } = await guard.supabase.rpc('get_latest_draft', {
      p_article_id: articleId,
      p_user_id: guard.profileId,
    })

    return NextResponse.json({ draft })
  } catch (error) {
    return handleBoundaryError(error, 'admin-articles-autosave-get')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'POST', 'OPTIONS'])
}
