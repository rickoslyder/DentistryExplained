import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { escapeHtmlText } from '@/lib/primitives/sanitize'
import { sanitizeMdxArticleContent } from '@/lib/primitives/mdx-safe'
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

function sanitizeDraftFields(
  fields: Omit<z.infer<typeof autosaveSchema>, 'articleId' | 'expectedVersion'>
) {
  return {
    ...fields,
    ...(fields.title !== undefined ? { title: escapeHtmlText(fields.title) } : {}),
    ...(fields.content !== undefined ? { content: sanitizeMdxArticleContent(fields.content) } : {}),
    ...(fields.excerpt !== undefined ? { excerpt: escapeHtmlText(fields.excerpt) } : {}),
    ...(fields.seo_title !== undefined ? { seo_title: escapeHtmlText(fields.seo_title) } : {}),
    ...(fields.seo_description !== undefined
      ? { seo_description: escapeHtmlText(fields.seo_description) }
      : {}),
    ...(fields.tags !== undefined ? { tags: fields.tags.map((t) => escapeHtmlText(t)) } : {}),
  }
}

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_articles')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validatedData = autosaveSchema.parse(body)
    const { expectedVersion, articleId, ...rawDraftFields } = validatedData
    const draftFields = sanitizeDraftFields(rawDraftFields)

    if (articleId) {
      // Mandatory optimistic version fencing for existing articles (never default to currentVersion)
      if (expectedVersion === undefined) {
        return NextResponse.json(
          { error: 'expectedVersion is required when autosaving an existing article' },
          { status: 400 }
        )
      }

      // Fail closed on missing article or unrecognized status (never default to 'draft')
      const { data: articleRow, error: articleError } = await guard.supabase
        .from('articles')
        .select('id, status')
        .eq('id', articleId)
        .single()

      if (articleError || !articleRow) {
        return NextResponse.json({ error: 'Article not found' }, { status: 404 })
      }

      const currentStatus = normalizeArticleStatus(articleRow.status)
      if (!currentStatus) {
        return NextResponse.json(
          { error: 'Article has an unrecognized status; autosave refused' },
          { status: 409 }
        )
      }

      const { data: latestDraft } = await guard.supabase
        .from('article_drafts')
        .select('draft_version')
        .eq('article_id', articleId)
        .eq('user_id', guard.profileId)
        .order('draft_version', { ascending: false })
        .limit(1)
        .single()

      const currentVersion = latestDraft?.draft_version ?? 0

      const decision = canApplyAutosave(currentStatus, currentVersion, expectedVersion)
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
        // Postgres unique violation on (article_id, user_id, draft_version) -> 409 Conflict
        if (draftError.code === '23505') {
          return NextResponse.json(
            {
              error: 'Concurrent autosave version conflict; reload latest draft',
              currentVersion: decision.nextVersion,
              status: currentStatus,
            },
            { status: 409 }
          )
        }
        console.error('Error creating draft:', draftError.message)
        return NextResponse.json({ error: 'Failed to save draft' }, { status: 500 })
      }

      // Post-insert fencing verification against concurrent archive or duplicate draft_version race
      const [{ data: recheckArticle }, { data: competingDrafts }] = await Promise.all([
        guard.supabase.from('articles').select('status').eq('id', articleId).single(),
        guard.supabase
          .from('article_drafts')
          .select('id, draft_version, created_at')
          .eq('article_id', articleId)
          .eq('user_id', guard.profileId)
          .gte('draft_version', decision.nextVersion)
          .order('draft_version', { ascending: false })
          .order('created_at', { ascending: true }),
      ])

      const recheckStatus = normalizeArticleStatus(recheckArticle?.status)
      const highestCompeting = competingDrafts?.[0]
      const lostVersionRace =
        Boolean(competingDrafts && competingDrafts.length > 1) &&
        highestCompeting?.id !== draft.id

      if (recheckStatus === 'archived' || !recheckStatus || lostVersionRace) {
        // Compensate by removing losing/archived draft row and fail closed with 409
        await guard.supabase
          .from('article_drafts')
          .delete()
          .eq('id', draft.id)
          .then(undefined, () => {})

        return NextResponse.json(
          {
            error:
              recheckStatus === 'archived'
                ? 'Article was archived concurrently; autosave aborted'
                : 'Concurrent autosave conflict detected; reload latest draft',
            currentVersion: highestCompeting?.draft_version ?? decision.nextVersion,
            status: recheckStatus ?? currentStatus,
          },
          { status: 409 }
        )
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
