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
import {
  buildConfiguredProxyFetchOptions,
  safeFetch,
} from '@/lib/primitives/http-safe'

// Schema for generated terms
const generatedTermSchema = z.object({
  term: z.string().min(1).max(100),
  definition: z.string().min(10).max(500),
  pronunciation: z.string().nullable(),
  also_known_as: z.array(z.string()).nullable(),
  related_terms: z.array(z.string()).nullable(),
  category: z.enum(['anatomy', 'conditions', 'procedures', 'materials', 'orthodontics', 'pediatric', 'costs', 'prosthetics', 'specialties']),
  difficulty: z.enum(['basic', 'advanced']),
  example: z.string().nullable()
})

const requestSchema = z.object({
  count: z.number().min(1).max(10).default(5),
  category: z.enum(['anatomy', 'conditions', 'procedures', 'materials', 'orthodontics', 'pediatric', 'costs', 'prosthetics', 'specialties', 'any']).optional(),
  difficulty: z.enum(['basic', 'advanced', 'mixed']).optional()
})

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('manage_glossary')
    if (!guard.ok) return guard.response
    const supabase = guard.supabase

    // Parse and validate bounded request body
    const body = await readBoundedJson(request)
    const { count, category, difficulty } = requestSchema.parse(body)

    // Get existing terms to avoid duplicates
    const { data: existingTerms } = await supabase
      .from('glossary_terms')
      .select('term, category')
    
    const existingTermNames = new Set(existingTerms?.map(t => t.term.toLowerCase()) || [])

    // Build prompt based on parameters
    const categoryFilter = category && category !== 'any' ? `in the "${category}" category` : ''
    const difficultyFilter = difficulty && difficulty !== 'mixed' ? `at the "${difficulty}" level` : ''
    
    const systemPrompt = `You are a UK dental terminology expert with deep knowledge of NHS dentistry and British dental practices. 
Your task is to generate unique, high-quality dental glossary terms that don't exist in the provided list.

Think carefully about:
1. Terms commonly used in UK dental practices but often misunderstood by patients
2. NHS-specific terminology and band classifications
3. British English spelling and terminology (e.g., "anaesthetic" not "anesthetic")
4. Terms that bridge the gap between professional jargon and patient understanding
5. Contemporary dental technologies and treatments available in the UK

Each term should be practical, educational, and help patients better understand their dental care.`

    const userPrompt = `Generate ${count} unique dental glossary terms ${categoryFilter} ${difficultyFilter}.
      
Existing terms to avoid (case-insensitive): ${Array.from(existingTermNames).join(', ')}

Return a JSON array with exactly ${count} objects matching this schema:
{
  "term": "string (the dental term)",
  "definition": "string (clear, concise definition for UK patients)",
  "pronunciation": "string or null (phonetic pronunciation if complex)",
  "also_known_as": ["array of alternative names"] or null,
  "related_terms": ["array of related term names"] or null,
  "category": "anatomy|conditions|procedures|materials|orthodontics|pediatric|costs|prosthetics|specialties",
  "difficulty": "basic|advanced",
  "example": "string (example sentence using the term) or null"
}

Important:
- Ensure terms are relevant to UK dentistry
- Include NHS band information for cost-related terms
- Use British English spelling
- Make definitions patient-friendly
- Only include pronunciation for complex terms
- Related terms should reference other glossary terms when possible`

    // Check if LiteLLM is configured
    if (!isLiteLLMConfigured()) {
      return NextResponse.json({ 
        error: 'AI service not configured' 
      }, { status: 503 })
    }

    // Call LiteLLM API via SSRF-hardened safeFetch pinned to configured proxy host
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
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt + '\n\nReturn your response as a JSON array.' },
          ],
          temperature: 0.7,
          max_tokens: 3000,
          stream: false,
        }),
      })
    )

    if (!response.ok) {
      console.error('LiteLLM API error:', response.status)
      return NextResponse.json({ error: 'Failed to generate terms' }, { status: 502 })
    }

    const aiData = await response.json() as any
    let content = aiData.choices?.[0]?.message?.content || '[]'
    
    // Clean up the response - remove markdown code blocks if present
    content = content.trim()
    if (content.startsWith('```json')) {
      content = content.slice(7)
    } else if (content.startsWith('```')) {
      content = content.slice(3)
    }
    if (content.endsWith('```')) {
      content = content.slice(0, -3)
    }
    content = content.trim()
    
    const generatedContent = safeJsonParse<any>(content)

    // Extract array from response (handle different response formats)
    let terms = Array.isArray(generatedContent) ? generatedContent : 
                generatedContent.terms || generatedContent.glossary_terms || []

    // Validate and filter generated terms
    const validTerms = []
    for (const term of terms) {
      try {
        const validated = generatedTermSchema.parse(term)
        // Double-check it's not a duplicate
        if (!existingTermNames.has(validated.term.toLowerCase())) {
          validTerms.push(validated)
        }
      } catch (error) {
        console.error('Invalid generated term:', term, error)
      }
    }

    // Get category distribution for existing terms
    const categoryStats = existingTerms?.reduce((acc, term) => {
      if (term.category) {
        acc[term.category] = (acc[term.category] || 0) + 1
      }
      return acc
    }, {} as Record<string, number>) || {}

    return NextResponse.json({
      terms: validTerms,
      metadata: {
        requested: count,
        generated: validTerms.length,
        existingTermsCount: existingTermNames.size,
        categoryDistribution: categoryStats
      }
    })

  } catch (error) {
    return handleBoundaryError(error, 'glossary-generate')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}