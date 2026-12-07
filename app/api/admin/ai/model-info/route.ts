import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { buildConfiguredProxyFetchOptions, safeFetch } from '@/lib/primitives/http-safe'
import { NextRequest, NextResponse } from 'next/server'

export async function GET(request: NextRequest) {
  const guard = await requireAdminAction('use_admin_ai')
  if (!guard.ok) return guard.response

  try {
    const searchParams = request.nextUrl.searchParams
    const modelId = searchParams.get('model')
    
    if (!modelId) {
      return new NextResponse('Model ID is required', { status: 400 })
    }
    
    const proxyUrl = process.env.LITELLM_PROXY_URL || ''

    // Try to fetch model info from LiteLLM proxy
    let modelInfo = null
    try {
      const response = await safeFetch(
        `${proxyUrl}/model/info`,
        buildConfiguredProxyFetchOptions(proxyUrl, {
          method: 'GET',
          signal: request.signal,
          headers: {
            'Authorization': `Bearer ${process.env.LITELLM_API_KEY}`,
            'Content-Type': 'application/json',
          },
        })
      )
      
      if (response.ok) {
        const data = await response.json()
        // Find the specific model in the response
        if (data.data && Array.isArray(data.data)) {
          const modelData = data.data.find((m: any) => 
            m.model_name === modelId || 
            m.litellm_params?.model === modelId ||
            m.model_info?.id === modelId
          )
          if (modelData) {
            modelInfo = modelData
          }
        }
      }
    } catch (error) {
      console.log('Could not fetch model info from LiteLLM:', error)
    }
    
    // If we couldn't get model info, provide basic defaults
    if (!modelInfo) {
      modelInfo = {
        model_name: modelId,
        litellm_params: {
          model: modelId,
        },
        model_info: {
          id: modelId,
          mode: 'chat',
          supports_function_calling: modelId.includes('gpt') || modelId.includes('claude'),
          supports_parallel_function_calling: modelId.includes('gpt-4'),
          supports_vision: modelId.includes('vision') || modelId.includes('gpt-4o'),
        }
      }
    }
    
    // Try to check supported OpenAI params
    let supportedParams = {}
    try {
      const paramsResponse = await safeFetch(
        `${proxyUrl}/utils/supported_openai_params`,
        buildConfiguredProxyFetchOptions(proxyUrl, {
          method: 'POST',
          signal: request.signal,
          headers: {
            'Authorization': `Bearer ${process.env.LITELLM_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ model: modelId }),
        })
      )
      
      if (paramsResponse.ok) {
        supportedParams = await paramsResponse.json()
      }
    } catch (error) {
      console.log('Could not fetch supported params:', error)
      // Provide reasonable defaults
      supportedParams = {
        temperature: true,
        top_p: true,
        max_tokens: true,
        stream: true,
        frequency_penalty: modelId.includes('gpt'),
        presence_penalty: modelId.includes('gpt'),
        n: true,
        stop: true,
      }
    }
    
    return NextResponse.json({
      modelInfo,
      supportedParams,
      // Add usage recommendations
      recommendations: getModelRecommendations(modelId),
      // Add model capabilities based on ID
      capabilities: {
        streaming: true,
        functionCalling: modelId.includes('gpt') || modelId.includes('claude'),
        vision: modelId.includes('vision') || modelId.includes('gpt-4o'),
        reasoning: modelId.includes('o1') || modelId.includes('o4'),
        contextWindow: getContextWindow(modelId),
      }
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-ai-model-info')
  }
}

function getModelRecommendations(modelId: string): {
  temperature: number
  topP: number
  maxTokens: number
  systemPrompt: string
} {
  const basePrompt = `You are a helpful dental assistant providing evidence-based information about oral health. You are part of Dentistry Explained, the UK's premier dental education platform.

Key guidelines:
- Provide accurate, evidence-based information
- Use clear, accessible language appropriate for patients
- Always recommend consulting a dental professional for specific concerns
- Be empathetic and supportive
- Cite sources when providing medical information
- Avoid diagnosing conditions - focus on education`

  const recommendations: Record<string, any> = {
    'o4-mini': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 4000,
      systemPrompt: basePrompt + '\n\nUse your reasoning capabilities to provide thorough, well-structured responses.',
    },
    'gpt-4o': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 2000,
      systemPrompt: basePrompt,
    },
    'gpt-4o-mini': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 2000,
      systemPrompt: basePrompt,
    },
    'gpt-4-turbo': {
      temperature: 0.6,
      topP: 0.9,
      maxTokens: 2000,
      systemPrompt: basePrompt,
    },
    'gpt-3.5-turbo': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 1500,
      systemPrompt: basePrompt + '\n\nBe concise but informative in your responses.',
    },
    'claude-3-opus': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 2000,
      systemPrompt: basePrompt + '\n\nProvide detailed, nuanced responses when appropriate.',
    },
    'claude-3-sonnet': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 2000,
      systemPrompt: basePrompt,
    },
    'claude-3-haiku': {
      temperature: 0.7,
      topP: 0.9,
      maxTokens: 1500,
      systemPrompt: basePrompt + '\n\nBe concise and direct in your responses.',
    },
  }
  
  return recommendations[modelId] || {
    temperature: 0.7,
    topP: 0.9,
    maxTokens: 1500,
    systemPrompt: basePrompt,
  }
}

function getContextWindow(modelId: string): number {
  const contextWindows: Record<string, number> = {
    'o4-mini': 100000,
    'gpt-4o': 128000,
    'gpt-4o-mini': 128000,
    'gpt-4-turbo': 128000,
    'gpt-4': 8192,
    'gpt-3.5-turbo': 16385,
    'claude-3-opus': 200000,
    'claude-3-sonnet': 200000,
    'claude-3-haiku': 200000,
    'gemini-pro': 32768,
  }
  
  return contextWindows[modelId] || 4096
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["GET","OPTIONS"])
}
