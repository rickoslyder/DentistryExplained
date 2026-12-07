import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { ApiErrors, getRequestId } from '@/lib/api-errors'
import { withRateLimit, compose } from '@/lib/api-middleware'
import { requireAdminAction } from '@/lib/primitives/auth-guard'
import {
  handleBoundaryError,
  handleCorsPreflight,
  readBoundedJson,
} from '@/lib/primitives/api-boundary'
import { sendEmail } from '@/lib/email/send-email'
import { renderEmailTemplate } from '@/lib/email/template-renderer'

const testEmailSchema = z.object({
  to: z.string().email().max(254),
  variables: z.record(z.string(), z.unknown()).optional(),
})

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const requestId = getRequestId(request)
  const { id } = await Promise.resolve(params)

  return compose(withRateLimit(60000, 10))(async (req: NextRequest) => {
    try {
      const guard = await requireAdminAction('manage_email_templates', requestId)
      if (!guard.ok) return guard.response

      const body = await readBoundedJson(req)
      const { to, variables = {} } = testEmailSchema.parse(body)

      const { data: template, error } = await guard.supabase
        .from('email_templates')
        .select('*')
        .eq('id', id)
        .single()

      if (error || !template) {
        return ApiErrors.notFound('Template', 'send_test_email', requestId)
      }

      const testVariables = {
        userName: 'Test User',
        userEmail: to,
        professionalName: 'Dr. Test Professional',
        gdcNumber: 'TEST123',
        articleTitle: 'Test Article Title',
        articleExcerpt: 'This is a test article excerpt for email template testing...',
        articleUrl: 'https://dentistry-explained.com/test',
        articleCategory: 'Test Category',
        ...variables,
      }

      const rendered = renderEmailTemplate(template, testVariables)
      const result = await sendEmail({
        to,
        subject: `[TEST] ${rendered.subject}`,
        html: rendered.body_html,
        text: rendered.body_text,
      })

      if (!result.success) {
        return ApiErrors.internal(new Error('Failed to send test email'), 'send_test_email', requestId)
      }

      return NextResponse.json({
        success: true,
        message: `Test email sent to ${to}`,
      })
    } catch (error) {
      return handleBoundaryError(error, 'send_test_email', requestId)
    }
  })(request)
}

export async function OPTIONS(request: NextRequest) {
  return handleCorsPreflight(request, ['POST', 'OPTIONS'])
}
