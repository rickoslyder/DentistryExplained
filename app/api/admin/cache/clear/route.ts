import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { cacheManager, cacheInvalidator } from '@/lib/cache'
import { ApiErrors } from '@/lib/api-errors'

export async function POST(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_cache')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const body = await readBoundedJson<{
      provider?: string
      tags?: string[]
      pattern?: string
    }>(request)
    const { provider, tags, pattern } = body
    
    let result
    
    if (tags && tags.length > 0) {
      // Clear by tags
      result = await cacheInvalidator.invalidateByTags(tags)
      return NextResponse.json({ 
        success: true, 
        message: `Invalidated ${result.keysInvalidated} items with tags: ${tags.join(', ')}`,
        details: result
      })
    } else if (pattern) {
      // Clear by pattern
      result = await cacheInvalidator.invalidateByPattern(pattern)
      return NextResponse.json({ 
        success: true, 
        message: `Invalidated ${result.keysInvalidated} items matching pattern: ${pattern}`,
        details: result
      })
    } else if (provider) {
      // Clear specific provider
      const specificProvider = cacheManager.getProvider(provider)
      if (!specificProvider) {
        return ApiErrors.badRequest('Invalid cache provider')
      }
      await specificProvider.clear()
      return NextResponse.json({ 
        success: true, 
        message: `Cleared ${provider} cache`
      })
    } else {
      // Clear all caches
      await cacheManager.clear()
      return NextResponse.json({ 
        success: true, 
        message: 'All caches cleared successfully' 
      })
    }
  } catch (error) {
    return handleBoundaryError(error, 'cache-clear')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}