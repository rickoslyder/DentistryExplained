import { requireAdminPageAction } from '@/lib/primitives/auth-guard'

export const dynamic = 'force-dynamic'

export default async function EmailTemplatesAdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdminPageAction('manage_email_templates')
  return <>{children}</>
}
