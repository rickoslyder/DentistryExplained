import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { liteLLMConfig, isLiteLLMConfigured } from '@/lib/config/litellm'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
  safeJsonParse,
} from '@/lib/primitives/api-boundary'
import { safeFetch } from '@/lib/primitives/http-safe'

const metadataSuggestionSchema = z.object({
  term_id: z.string(),
  term: z.string(),
  suggestions: z.object({
    category: z.enum(['anatomy', 'conditions', 'procedures', 'materials', 'orthodontics', 'pediatric', 'costs', 'prosthetics', 'specialties']).nullable(),
    difficulty: z.enum(['basic', 'advanced']).nullable(),
    pronunciation: z.string().nullable(),
    also_known_as: z.array(z.string()).nullable(),
    related_terms: z.array(z.string()).nullable(),
    example: z.string().nullable(),
  }),
})

const requestSchema = z.object({
  term_ids: z.union([z.literal('all'), z.array(z.string().uuid()).max(200)]),
  fields: z.array(z.enum(['category', 'difficulty', 'pronunciation', 'also_known_as', 'related_terms', 'example'])).optional(),
})

function createSSEMessage(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`
}

export async function POST(request: NextRequest) {
  try {
    // Fail closed BEFORE opening HTTP 200 SSE stream
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response

    if (!isLiteLLMConfigured()) {
      return NextResponse.json({ error: 'AI service not configured' }, { status: 503 })
    }

    const body = await readBoundedJson(request)
    const { term_ids, fields } = requestSchema.parse(body)

    const sessionId = crypto.randomUUID()
    const encoder = new TextEncoder()
    const supabase = guard.supabase

    const stream = new ReadableStream({
      async start(controller) {
        try {
          controller.enqueue(
            encoder.encode(
              createSSEMessage({
                type: 'connected',
                sessionId,
                message: 'Starting metadata enhancement...',
              })
            )
          )

          let query = supabase
            .from('glossary_terms')
            .select('id, term, definition, category, difficulty, pronunciation, also_known_as, related_terms, example')

          if (term_ids === 'all') {
            query = query.or(
              'category.is.null,difficulty.is.null,pronunciation.is.null,also_known_as.is.null,related_terms.is.null,example.is.null'
            )
          } else {
            query = query.in('id', term_ids)
          }

          const { data: terms, error: termsError } = await query
          if (termsError) {
            controller.enqueue(encoder.encode(createSSEMessage({ type: 'error', message: 'Failed to fetch terms' })))
            controller.close()
            return
          }

          if (!terms || terms.length === 0) {
            controller.enqueue(
              encoder.encode(createSSEMessage({ type: 'complete', suggestions: [], metadata: { totalTerms: 0 } }))
            )
            controller.close()
            return
          }

          const { data: allTerms } = await supabase.from('glossary_terms').select('term').order('term')
          const existingTerms = allTerms?.map((t) => t.term) || []

          const termsToProcess = terms
            .map((term) => {
              const fieldsToGenerate: string[] = []
              const want = (f: 'category' | 'difficulty' | 'pronunciation' | 'also_known_as' | 'related_terms' | 'example') =>
                !fields || fields.includes(f)

              if (want('category') && !term.category) fieldsToGenerate.push('category')
              if (want('difficulty') && !term.difficulty) fieldsToGenerate.push('difficulty')
              if (want('pronunciation') && !term.pronunciation) fieldsToGenerate.push('pronunciation')
              if (want('also_known_as') && (!term.also_known_as || term.also_known_as.length === 0)) fieldsToGenerate.push('also_known_as')
              if (want('related_terms') && (!term.related_terms || term.related_terms.length === 0)) fieldsToGenerate.push('related_terms')
              if (want('example') && !term.example) fieldsToGenerate.push('example')

              return {
                term_id: term.id,
                term: term.term,
                definition: term.definition,
                current_metadata: {
                  category: term.category,
                  difficulty: term.difficulty,
                  pronunciation: term.pronunciation,
                  also_known_as: term.also_known_as,
                  related_terms: term.related_terms,
                  example: term.example,
                },
                fields_to_generate: fieldsToGenerate,
              }
            })
            .filter((t) => t.fields_to_generate.length > 0)

          if (termsToProcess.length === 0) {
            controller.enqueue(
              encoder.encode(
                createSSEMessage({
                  type: 'complete',
                  suggestions: [],
                  metadata: { totalTerms: 0, message: 'All selected terms already have values for the requested fields.' },
                })
              )
            )
            controller.close()
            return
          }

          const BATCH_SIZE = 10
          const batches = []
          for (let i = 0; i < termsToProcess.length; i += BATCH_SIZE) {
            batches.push(termsToProcess.slice(i, i + BATCH_SIZE))
          }

          const allSuggestions = []
          const allowedProxyHost = (() => {
            try {
              return [new URL(liteLLMConfig.proxyUrl).hostname]
            } catch {
              return []
            }
          })()

          for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
            if (request.signal.aborted) break
            const batch = batches[batchIndex]

            controller.enqueue(
              encoder.encode(
                createSSEMessage({
                  type: 'batch-start',
                  batchNumber: batchIndex + 1,
                  totalBatches: batches.length,
                  batchSize: batch.length,
                  message: `Processing batch ${batchIndex + 1} of ${batches.length}...`,
                })
              )
            )

            const prompt = `You are a UK dental terminology expert. Analyze these dental glossary terms and suggest metadata ONLY for the specified missing fields.\n\nTerms:\n${JSON.stringify(batch)}\n\nAvailable terms: ${existingTerms.join(', ')}\n\nRespond with JSON: {"suggestions":[{"term_id":"...","term":"...","suggestions":{"category":null,"difficulty":null,"pronunciation":null,"also_known_as":null,"related_terms":null,"example":null}}]}`

            try {
              const response = await safeFetch(`${liteLLMConfig.proxyUrl}/chat/completions`, {
                method: 'POST',
                allowedHosts: allowedProxyHost,
                allowConfiguredPrivateHost: true,
                timeoutMs: 30_000,
                signal: request.signal,
                headers: {
                  'Content-Type': 'application/json',
                  Authorization: `Bearer ${liteLLMConfig.apiKey}`,
                },
                body: JSON.stringify({
                  model: liteLLMConfig.defaultModel,
                  messages: [
                    { role: 'system', content: 'You are a UK dental terminology expert. Always respond with valid JSON.' },
                    { role: 'user', content: prompt },
                  ],
                  temperature: 0.3,
                  max_tokens: 2000,
                  stream: false,
                }),
              })

              if (!response.ok) {
                throw new Error(`LiteLLM status ${response.status}`)
              }

              const data = (await response.json()) as any
              let content = String(data.choices?.[0]?.message?.content || '{}').trim()
              if (content.startsWith('```json')) content = content.slice(7)
              else if (content.startsWith('```')) content = content.slice(3)
              if (content.endsWith('```')) content = content.slice(0, -3)

              const parsedResponse = safeJsonParse<{ suggestions?: unknown[] }>(content.trim())
              const list = Array.isArray(parsedResponse.suggestions) ? parsedResponse.suggestions : []

              for (const suggestion of list) {
                const parsed = metadataSuggestionSchema.safeParse(suggestion)
                if (parsed.success) {
                  allSuggestions.push(parsed.data)
                  controller.enqueue(
                    encoder.encode(
                      createSSEMessage({
                        type: 'term-processed',
                        term: parsed.data.term,
                        termId: parsed.data.term_id,
                      })
                    )
                  )
                }
              }

              controller.enqueue(
                encoder.encode(
                  createSSEMessage({
                    type: 'batch-complete',
                    batchNumber: batchIndex + 1,
                    processedCount: list.length,
                  })
                )
              )
            } catch {
              controller.enqueue(
                encoder.encode(
                  createSSEMessage({
                    type: 'batch-error',
                    batchNumber: batchIndex + 1,
                    message: `Failed to process batch ${batchIndex + 1}`,
                  })
                )
              )
            }
          }

          controller.enqueue(
            encoder.encode(
              createSSEMessage({
                type: 'complete',
                suggestions: allSuggestions,
                metadata: {
                  totalTerms: terms.length,
                  totalSuggestions: allSuggestions.length,
                  batchesProcessed: batches.length,
                },
              })
            )
          )
        } catch {
          controller.enqueue(encoder.encode(createSSEMessage({ type: 'error', message: 'Stream processing error' })))
        } finally {
          controller.close()
        }
      },
    })

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-enhance-stream')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
