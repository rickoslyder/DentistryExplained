import { requireAdminAction } from '@/lib/primitives/auth-guard'
import { handleCorsPreflight, readBoundedJson, handleBoundaryError } from '@/lib/primitives/api-boundary'
import { NextRequest, NextResponse } from 'next/server'
import { cacheWarmer } from '@/lib/cache'
import { ApiErrors } from '@/lib/api-errors'
import { z } from 'zod'

const warmCacheSchema = z.object({
  strategy: z.enum(['popular', 'recent', 'manual']).optional().default('popular'),
  items: z.array(z.object({
    key: z.string(),
    fetcher: z.string(),
    params: z.any().optional()
  })).optional()
})

export async function POST(request: NextRequest) {
  const _adminGuard = await requireAdminAction('manage_cache')
  if (!_adminGuard.ok) return _adminGuard.response

  try {
    const body = await readBoundedJson(request)
    const validation = warmCacheSchema.safeParse(body)
    
    if (!validation.success) {
      return ApiErrors.fromValidationError(validation.error)
    }
    
    const { strategy, items } = validation.data
    
    if (strategy === 'manual' && items) {
      // Warm specific items
      const results = await Promise.allSettled(
        items.map(item => cacheWarmer.warmItem(item))
      )
      
      const succeeded = results.filter(r => r.status === 'fulfilled').length
      const failed = results.filter(r => r.status === 'rejected').length
      
      return NextResponse.json({
        success: true,
        message: `Warmed ${succeeded} items successfully`,
        details: {
          succeeded,
          failed,
          total: items.length
        }
      })
    } else {
      // Use predefined strategy
      const result = await cacheWarmer.warm(strategy)
      
      return NextResponse.json({
        success: true,
        message: `Cache warming completed using ${strategy} strategy`,
        details: result
      })
    }
  } catch (error) {
    return handleBoundaryError(error, 'cache-warm')
  }
}

// Handle OPTIONS requests for CORS
export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ["POST","OPTIONS"])
}