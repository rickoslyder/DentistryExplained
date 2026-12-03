import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleBoundaryError, handleCorsPreflight } from '@/lib/primitives/api-boundary'
import { buildConfiguredProxyFetchOptions, safeFetch } from '@/lib/primitives/http-safe'
import { NextRequest, NextResponse } from 'next/server'

export async function GET(request: NextRequest) {
  const guard = await requireAdminAction('use_admin_ai')
  if (!guard.ok) return guard.response

  try {
    const proxyUrl = process.env.LITELLM_PROXY_URL || ''
    // Fetch models from LiteLLM proxy via SSRF-hardened safeFetch
    const response = await safeFetch(
      `${proxyUrl}/v1/models`,
      buildConfiguredProxyFetchOptions(proxyUrl, {
        signal: request.signal,
        headers: {
          'Authorization': `Bearer ${process.env.LITELLM_API_KEY}`,
          'Content-Type': 'application/json',
        },
      })
    )
    
    if (!response.ok) {
      throw new Error(`Failed to fetch models: ${response.statusText}`)
    }
    
    const data = await response.json()
    
    // Transform the response to include additional metadata
    const allModels = data.data.map((model: any) => ({
      id: model.id,
      name: model.id,
      provider: model.id.split('/')[0] || model.id.includes('gpt') ? 'openai' : 
                model.id.includes('claude') ? 'anthropic' : 
                model.id.includes('gemini') ? 'google' : 
                model.id.includes('o4') || model.id.includes('o3') || model.id.includes('o1') ? 'openai' : 'unknown',
      created: model.created,
      // Add friendly display names
      displayName: getModelDisplayName(model.id),
      // Add model capabilities based on known models
      capabilities: getModelCapabilities(model.id),
    }))
    
    // Remove duplicates by id
    const uniqueModels = allModels.reduce((acc: any[], model: any) => {
      if (!acc.find(m => m.id === model.id)) {
        acc.push(model)
      }
      return acc
    }, [])
    
    return NextResponse.json({
      models: uniqueModels,
      total: uniqueModels.length,
    })
  } catch (error) {
    return handleBoundaryError(error, 'admin-ai-models')
  }
}

function getModelDisplayName(modelId: string): string {
  const displayNames: Record<string, string> = {
    'o4-mini': 'O4 Mini (Reasoning)',
    'gpt-4o': 'GPT-4 Omni',
    'gpt-4o-mini': 'GPT-4 Omni Mini',
    'gpt-4-turbo': 'GPT-4 Turbo',
    'gpt-4': 'GPT-4',
    'gpt-3.5-turbo': 'GPT-3.5 Turbo',
    'claude-3-opus': 'Claude 3 Opus',
    'claude-3-sonnet': 'Claude 3 Sonnet',
    'claude-3-haiku': 'Claude 3 Haiku',
    'gemini-pro': 'Gemini Pro',
    'gemini-pro-vision': 'Gemini Pro Vision',
  }
  
  return displayNames[modelId] || modelId
}

function getModelCapabilities(modelId: string): {
  contextWindow: number
  supportsVision: boolean
  supportsFunctions: boolean
  maxOutputTokens: number
} {
  const capabilities: Record<string, any> = {
    'o4-mini': {
      contextWindow: 200000,
      supportsVision: true,
      supportsFunctions: true,
      maxOutputTokens: 100000,
    },
    'gpt-4o': {
      contextWindow: 128000,
      supportsVision: true,
      supportsFunctions: true,
      maxOutputTokens: 16384,
    },
    'gpt-4o-mini': {
      contextWindow: 128000,
      supportsVision: true,
      supportsFunctions: true,
      maxOutputTokens: 16384,
    },
    'gpt-4-turbo': {
      contextWindow: 128000,
      supportsVision: true,
      supportsFunctions: true,
      maxOutputTokens: 4096,
    },
    'gpt-4': {
      contextWindow: 8192,
      supportsVision: false,
      supportsFunctions: true,
      maxOutputTokens: 4096,
    },
    'gpt-3.5-turbo': {
      contextWindow: 16385,
      supportsVision: false,
      supportsFunctions: true,
      maxOutputTokens: 4096,
    },
    'claude-3-opus': {
      contextWindow: 200000,
      supportsVision: true,
      supportsFunctions: false,
      maxOutputTokens: 4096,
    },
    'claude-3-sonnet': {
      contextWindow: 200000,
      supportsVision: true,
      supportsFunctions: false,
      maxOutputTokens: 4096,
    },
    'claude-3-haiku': {
      contextWindow: 200000,
      supportsVision: true,
      supportsFunctions: false,
      maxOutputTokens: 4096,
    },
    'gemini-pro': {
      contextWindow: 32760,
      supportsVision: false,
      supportsFunctions: true,
      maxOutputTokens: 8192,
    },
    'gemini-pro-vision': {
      contextWindow: 32760,
      supportsVision: true,
      supportsFunctions: false,
      maxOutputTokens: 8192,
    },
  }
  
  return capabilities[modelId] || {
    contextWindow: 4096,
    supportsVision: false,
    supportsFunctions: false,
    maxOutputTokens: 2048,
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["GET","OPTIONS"])
}
