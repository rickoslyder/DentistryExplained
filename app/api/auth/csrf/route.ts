import { NextRequest, NextResponse } from 'next/server'
import { ensureCSRFToken } from '@/lib/csrf'
import { buildCorsHeaders, handleCorsPreflight } from '@/lib/primitives/api-boundary'

export async function GET(request: NextRequest) {
  try {
    const token = await ensureCSRFToken()

    return NextResponse.json(
      {
        token,
        expiresIn: 86400,
      },
      {
        headers: buildCorsHeaders(request, ['GET', 'OPTIONS']),
      }
    )
  } catch (error) {
    console.error('Failed to generate CSRF token:', error instanceof Error ? error.message : 'Unknown error')
    return NextResponse.json(
      { error: 'Failed to generate CSRF token' },
      {
        status: 500,
        headers: buildCorsHeaders(request, ['GET', 'OPTIONS']),
      }
    )
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['GET', 'OPTIONS'])
}
