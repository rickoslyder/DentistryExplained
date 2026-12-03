import { NextRequest, NextResponse } from 'next/server'
import { ApiErrors } from '@/lib/api-errors'
import { ResearchService, ResearchRequestSchema, formatResearchAsMarkdown } from '@/lib/research'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

export async function POST(request: NextRequest) {
  try {
    const guard = await requireAdminAction('use_admin_ai')
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const validatedData = ResearchRequestSchema.parse(body)

    const researchService = new ResearchService()

    const serviceHealthy = await researchService.checkHealth(request.signal)
    if (!serviceHealthy) {
      return ApiErrors.serviceUnavailable('Research service is currently unavailable')
    }

    const researchResult = await researchService.conductResearch(validatedData, request.signal)
    const formattedContent = formatResearchAsMarkdown(researchResult)

    return NextResponse.json({
      success: true,
      data: {
        content: formattedContent,
        metadata: researchResult.metadata,
        sources: researchResult.sources,
      },
    })
  } catch (error) {
    if (error instanceof Error && error.message.includes('Research service error')) {
      return ApiErrors.badGateway('Research service')
    }
    return handleBoundaryError(error, 'admin-research')
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
