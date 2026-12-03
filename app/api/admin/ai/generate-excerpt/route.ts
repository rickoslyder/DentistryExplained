import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { buildConfiguredProxyFetchOptions, safeFetch } from '@/lib/primitives/http-safe'
import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'

// Schema for excerpt generation request
const excerptRequestSchema = z.object({
  title: z.string().min(1).max(500),
  content: z.string().optional(),
  category: z.string().optional(),
  tags: z.array(z.string()).optional(),
})

export async function POST(request: NextRequest) {
  const guard = await requireAdminAction('use_admin_ai')
  if (!guard.ok) return guard.response

  try {
    // Parse and validate bounded request body
    const body = await readBoundedJson(request)
    const { title, content, category, tags } = excerptRequestSchema.parse(body)
    
    // Build context for AI
    const contextParts = []
    if (category && category !== 'uncategorized') {
      contextParts.push(`Category: ${category}`)
    }
    if (tags && tags.length > 0) {
      contextParts.push(`Tags: ${tags.join(', ')}`)
    }
    
    const context = contextParts.length > 0 ? `\n\nContext:\n${contextParts.join('\n')}` : ''
    
    // Create system prompt for excerpt generation
    const systemPrompt = `You are an expert medical content writer specializing in dental health education for UK patients. Your task is to generate compelling, SEO-friendly article excerpts that:

1. Summarize the key value proposition of the article
2. Use patient-friendly language while maintaining medical accuracy
3. Include relevant keywords naturally
4. Create curiosity to encourage clicks
5. Stay within 150-200 characters for optimal display
6. Reflect UK dental terminology and NHS context where relevant

Important guidelines:
- Write in British English
- Avoid medical jargon unless necessary
- Make it informative yet engaging
- Focus on benefits to the reader
- Include a subtle call-to-action feel`

    const userPrompt = `Generate a compelling excerpt for this dental article:

Title: ${title}${context}${content ? `\n\nArticle Preview:\n${content.substring(0, 500)}...` : ''}

Return only the excerpt text, no additional formatting or explanation.`

    // Call Gemini 2.5 Flash via SSRF-hardened safeFetch
    const proxyUrl = process.env.LITELLM_PROXY_URL || ''
    const response = await safeFetch(
      `${proxyUrl}/v1/chat/completions`,
      buildConfiguredProxyFetchOptions(proxyUrl, {
        method: 'POST',
        timeoutMs: 30_000,
        signal: request.signal,
        headers: {
          'Authorization': `Bearer ${process.env.LITELLM_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gemini-2.5-flash',
          messages: [
            {
              role: 'system',
              content: systemPrompt,
            },
            {
              role: 'user',
              content: userPrompt,
            },
          ],
          temperature: 0.7,
          max_tokens: 100,
          stream: false,
        }),
      })
    )
    
    if (!response.ok) {
      console.error('LiteLLM excerpt generation error:', response.status)
      return NextResponse.json(
        {
          success: false,
          error: 'Failed to generate excerpt',
        },
        { status: response.status >= 400 && response.status < 600 ? response.status : 502 }
      )
    }
    
    const data = await response.json() as any
    const excerpt = (data.choices?.[0]?.message?.content || '').trim()
    
    return NextResponse.json({
      success: true,
      excerpt,
      usage: data.usage,
      model: data.model,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-ai-generate-excerpt')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}