import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { renderEmailTemplate } from '@/lib/email/template-renderer'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'

const previewSchema = z.object({
  variables: z.record(z.string(), z.unknown()).optional(),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = getRequestId(request)
  const { id } = await Promise.resolve(params)

  try {
    const guard = await requireAdminAction('manage_email_templates', requestId)
    if (!guard.ok) return guard.response

    const body = await readBoundedJson(request)
    const { variables = {} } = previewSchema.parse(body)

    const { data: template, error } = await guard.supabase
      .from('email_templates')
      .select('*')
      .eq('id', id)
      .single()

    if (error || !template) {
      return ApiErrors.notFound('Template', 'preview_template', requestId)
    }

    const previewVariables = {
      userName: 'John Doe',
      userEmail: 'john.doe@example.com',
      professionalName: 'Dr. Sarah Smith',
      gdcNumber: '123456',
      articleTitle: 'Understanding Tooth Decay',
      articleExcerpt: 'Learn about the causes and prevention of tooth decay...',
      articleUrl: 'https://dentistry-explained.com/articles/tooth-decay',
      articleCategory: 'Dental Problems',
      ...variables,
    }

    const rendered = renderEmailTemplate(template, previewVariables)

    return NextResponse.json({
      preview: {
        subject: rendered.subject,
        body_html: rendered.body_html,
        body_text: rendered.body_text,
        variables_used: Object.keys(previewVariables),
      },
    })
  } catch (error) {
    return handleBoundaryError(error, 'preview_template', requestId)
  }
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
