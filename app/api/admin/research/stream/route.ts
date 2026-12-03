import { NextRequest } from 'next/server'
import { v4 as uuidv4 } from 'uuid'
import {
  ResearchRequestSchema,
  ResearchService,
  formatResearchAsMarkdown,
} from '@/lib/research'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('use_admin_ai')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validatedData = ResearchRequestSchema.parse(body)
    const userDbId = guard.profileId
    const supabase = guard.supabase

    const encoder = new TextEncoder()
    const stream = new TransformStream()
    const writer = stream.writable.getWriter()

    const sendMessage = async (data: Record<string, unknown>) => {
      if (request.signal.aborted) return
      try {
        await writer.write(encoder.encode(`data: ${JSON.stringify(data)}\n\n`))
      } catch {
        // Stream closed by client
      }
    }

    void (async () => {
      let researchOutputId: string | null = null
      let draftId: string | null = null

      try {
        const stages = [
          { id: 'init', name: 'Initializing research', status: 'completed' },
          { id: 'search', name: 'Searching for sources', status: 'active' },
          { id: 'analyze', name: 'Analyzing content', status: 'pending' },
          { id: 'synthesize', name: 'Synthesizing information', status: 'pending' },
          { id: 'generate', name: 'Generating report', status: 'pending' },
          { id: 'finalize', name: 'Finalizing document', status: 'pending' },
        ]

        await sendMessage({ type: 'stages', stages })

        const { data: researchOutput, error: researchError } = await supabase
          .from('research_outputs')
          .insert({
            id: uuidv4(),
            user_id: userDbId,
            topic: validatedData.topic,
            report_type: validatedData.reportType,
            audience: validatedData.audience,
            status: 'in_progress',
            metadata: {
              sources_count: validatedData.sourcesCount,
              focus_medical: validatedData.focusMedical,
              include_citations: validatedData.includeCitations,
              reading_level: validatedData.readingLevel,
            },
          })
          .select()
          .single()

        if (!researchError && researchOutput) {
          researchOutputId = researchOutput.id
          await sendMessage({ type: 'research_id', id: researchOutputId })
        }

        await sendMessage({
          type: 'stage_update',
          stageId: 'generate',
          update: { status: 'active', message: `Writing ${validatedData.audience} level content...` },
        })

        const researchService = new ResearchService()
        const validatedResponse = await researchService.conductResearch(validatedData, request.signal)

        await sendMessage({
          type: 'stage_update',
          stageId: 'generate',
          update: { status: 'completed' },
        })

        await sendMessage({
          type: 'stage_update',
          stageId: 'finalize',
          update: { status: 'active', message: 'Adding citations and formatting...' },
        })

        const formattedContent = formatResearchAsMarkdown(validatedResponse)

        if (researchOutputId) {
          await supabase
            .from('research_outputs')
            .update({
              status: 'completed',
              content: formattedContent,
              raw_response: validatedResponse,
              sources: validatedResponse.sources,
            })
            .eq('id', researchOutputId)
        }

        const { data: draft, error: draftError } = await supabase
          .from('article_drafts')
          .insert({
            user_id: userDbId,
            title: `Research: ${validatedData.topic}`,
            content: formattedContent,
            draft_version: 1,
            is_auto_save: true,
            metadata: {
              research_output_id: researchOutputId,
              created_from: 'research',
              research_params: validatedData,
            },
          })
          .select()
          .single()

        if (!draftError && draft) {
          draftId = draft.id
          await sendMessage({
            type: 'draft_created',
            draftId,
            message: 'Draft article created from research',
          })
        }

        await sendMessage({
          type: 'stage_update',
          stageId: 'finalize',
          update: { status: 'completed' },
        })

        await sendMessage({ type: 'content', content: formattedContent })
        await sendMessage({ type: 'complete', draftId })
      } catch (error) {
        console.error('Research stream error:', error instanceof Error ? error.message : 'Unknown error')
        if (researchOutputId) {
          await supabase
            .from('research_outputs')
            .update({
              status: 'failed',
              metadata: {
                failed_at: new Date().toISOString(),
              },
            })
            .eq('id', researchOutputId)
            .then(undefined, () => {})
        }

        await sendMessage({
          type: 'error',
          error: 'Research generation failed',
        })
      } finally {
        await writer.close().catch(() => {})
      }
    })()

    return new Response(stream.readable, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-research-stream')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
