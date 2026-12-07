import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { buildConfiguredProxyFetchOptions, safeFetch } from '@/lib/primitives/http-safe'
import { NextRequest, NextResponse } from 'next/server'

export async function POST(request: NextRequest) {
  const guard = await requireAdminAction('use_admin_ai')
  if (!guard.ok) return guard.response

  try {
    const body = await readBoundedJson<{ text?: string; model?: string }>(request)
    const { text, model } = body
    
    if (!text || typeof text !== 'string') {
      return new NextResponse('Text is required', { status: 400 })
    }
    
    // Create a proper request format for LiteLLM
    const requestBody = {
      messages: [{ role: 'user', content: text }],
      model: model || 'gpt-3.5-turbo'
    }
    
    // Try LiteLLM's token counter utility
    let tokenCount = 0
    let counted = false
    
    try {
      const proxyUrl = process.env.LITELLM_PROXY_URL || ''
      const response = await safeFetch(
        `${proxyUrl}/utils/token_counter`,
        buildConfiguredProxyFetchOptions(proxyUrl, {
          method: 'POST',
          signal: request.signal,
          headers: {
            'Authorization': `Bearer ${process.env.LITELLM_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(requestBody),
        })
      )
      
      if (response.ok) {
        const data = await response.json()
        tokenCount = data.input_tokens || data.token_count || data.count || 0
        counted = true
      }
    } catch (error) {
      console.log('Could not count tokens with LiteLLM:', error)
    }
    
    // Fallback: Use rough estimation if LiteLLM fails
    if (!counted) {
      // Rough estimation: ~4 characters per token for English text
      tokenCount = Math.ceil(text.length / 4)
    }
    
    // Calculate approximate costs
    const costs = calculateTokenCosts(model || 'gpt-3.5-turbo', { 
      prompt_tokens: tokenCount,
      completion_tokens: 0,
    })
    
    return NextResponse.json({
      tokenCount,
      model: model || 'gpt-3.5-turbo',
      approximateCost: costs.inputCost,
      // Add character count for reference
      characterCount: text.length,
      // Rough estimate of tokens to characters ratio
      ratio: text.length > 0 ? tokenCount / text.length : 0,
      // Indicate if this was an estimation
      estimated: !counted,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-ai-token-count')
  }
}

function calculateTokenCosts(model: string, usage: any): {
  inputCost: number
} {
  // Token costs per 1M tokens (approximate)
  const costs: Record<string, number> = {
    'o4-mini': 3,
    'gpt-4o': 2.5,
    'gpt-4o-mini': 0.15,
    'gpt-4-turbo': 10,
    'gpt-4': 30,
    'gpt-3.5-turbo': 0.5,
    'claude-3-opus': 15,
    'claude-3-sonnet': 3,
    'claude-3-haiku': 0.25,
    'gemini-pro': 0.5,
  }
  
  const modelCost = costs[model] || 1
  const inputCost = (usage.prompt_tokens / 1000000) * modelCost
  
  return { inputCost }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}
