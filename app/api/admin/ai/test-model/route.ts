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
    const body = await readBoundedJson<{
      model?: string
      temperature?: number
      maxTokens?: number
      systemPrompt?: string
      testMessage?: string
    }>(request)
    const { model, temperature, maxTokens, systemPrompt, testMessage } = body
    
    if (!model || !testMessage) {
      return new NextResponse('Model and test message are required', { status: 400 })
    }
    
    // Test the model with a simple chat completion
    const startTime = Date.now()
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
          model,
          messages: [
            {
              role: 'system',
              content: systemPrompt || 'You are a helpful assistant.',
            },
            {
              role: 'user',
              content: testMessage,
            },
          ],
          temperature: temperature || 0.7,
          max_tokens: maxTokens || 500,
          stream: false,
        }),
      })
    )
    
    const responseTime = Date.now() - startTime
    
    if (!response.ok) {
      console.error('LiteLLM test error:', response.status)
      return NextResponse.json(
        {
          success: false,
          error: 'Model test failed',
        },
        { status: response.status >= 400 && response.status < 600 ? response.status : 502 }
      )
    }
    
    const data = await response.json() as any
    
    return NextResponse.json({
      success: true,
      response: data.choices?.[0]?.message?.content,
      usage: data.usage,
      model: data.model,
      responseTime,
      // Include token costs if available
      costs: calculateTokenCosts(model, data.usage),
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-ai-test-model')
  }
}

function calculateTokenCosts(model: string, usage: any): {
  inputCost: number
  outputCost: number
  totalCost: number
  currency: string
} {
  // Token costs per 1M tokens (approximate)
  const costs: Record<string, { input: number; output: number }> = {
    'o4-mini': { input: 3, output: 12 },
    'gpt-4o': { input: 2.5, output: 10 },
    'gpt-4o-mini': { input: 0.15, output: 0.6 },
    'gpt-4-turbo': { input: 10, output: 30 },
    'gpt-4': { input: 30, output: 60 },
    'gpt-3.5-turbo': { input: 0.5, output: 1.5 },
    'claude-3-opus': { input: 15, output: 75 },
    'claude-3-sonnet': { input: 3, output: 15 },
    'claude-3-haiku': { input: 0.25, output: 1.25 },
    'gemini-pro': { input: 0.5, output: 1.5 },
  }
  
  const modelCosts = costs[model] || { input: 1, output: 2 }
  
  const inputCost = (usage.prompt_tokens / 1000000) * modelCosts.input
  const outputCost = (usage.completion_tokens / 1000000) * modelCosts.output
  
  return {
    inputCost,
    outputCost,
    totalCost: inputCost + outputCost,
    currency: 'USD',
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}
