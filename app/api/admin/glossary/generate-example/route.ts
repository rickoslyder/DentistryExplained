import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { buildConfiguredProxyFetchOptions, safeFetch } from '@/lib/primitives/http-safe'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { liteLLMConfig, isLiteLLMConfigured } from '@/lib/config/litellm'

const requestSchema = z.object({
  term: z.string().min(1),
  definition: z.string().min(1),
  difficulty: z.enum(['basic', 'advanced']).nullable().optional(),
  previousExample: z.string().optional(),
  feedback: z.string().optional(),
})

export async function POST(request: NextRequest) {
  const guard = await requireAdminAction('manage_glossary')
  if (!guard.ok) return guard.response

  try {
    // Parse and validate bounded request body
    const body = await readBoundedJson(request)
    const { term, definition, difficulty, previousExample, feedback } = requestSchema.parse(body)

    // Check if LiteLLM is configured
    if (!isLiteLLMConfigured()) {
      return NextResponse.json({ 
        error: 'AI service not configured' 
      }, { status: 503 })
    }

    // Create prompt based on difficulty level
    const difficultyContext = difficulty === 'basic' 
      ? 'Write for a general patient audience using simple, everyday language.'
      : difficulty === 'advanced'
      ? 'Write for dental professionals or well-informed patients using appropriate clinical terminology.'
      : 'Write for a general audience with clear, accessible language.'

    let prompt = `You are a UK dental education expert. Generate a single example sentence that demonstrates the use of the dental term "${term}" in context.

Term: ${term}
Definition: ${definition}

Requirements:
- ${difficultyContext}
- Use British English spelling and terminology
- Make it relevant to a UK dental context (mention NHS if appropriate)
- Keep it concise (one sentence, maximum 30 words)
- Make it practical and relatable
- Show the term being used naturally in conversation or explanation`

    // If regenerating with feedback, include the previous example and feedback
    if (previousExample && feedback) {
      prompt += `\n\nPrevious example: "${previousExample}"
User feedback: ${feedback}

Please generate a new example that addresses the feedback while maintaining all the requirements above.`
    }

    prompt += '\n\nExample sentence:'

    // Call LiteLLM proxy via SSRF-hardened safeFetch
    const response = await safeFetch(
      `${liteLLMConfig.proxyUrl}/chat/completions`,
      buildConfiguredProxyFetchOptions(liteLLMConfig.proxyUrl, {
        method: 'POST',
        timeoutMs: 30_000,
        signal: request.signal,
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${liteLLMConfig.apiKey}`,
        },
        body: JSON.stringify({
          model: liteLLMConfig.defaultModel,
          messages: [
            {
              role: 'system',
              content: 'You are a UK dental education expert. Generate concise, accurate example sentences for dental terms.'
            },
            {
              role: 'user',
              content: prompt
            }
          ],
          temperature: 0.7,
          max_tokens: 150,
          stream: false
        }),
      })
    )

    if (!response.ok) {
      console.error('LiteLLM API error:', response.status)
      return NextResponse.json({ error: 'Failed to generate example' }, { status: 502 })
    }

    const data = await response.json() as any
    const example = data.choices?.[0]?.message?.content?.trim() || ''
    
    // Clean up the response (remove quotes if present)
    const cleanExample = example.replace(/^["']|["']$/g, '').trim()
    
    return NextResponse.json({ 
      example: cleanExample,
      term,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-glossary-generate-example')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}