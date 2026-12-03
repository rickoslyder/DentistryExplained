import { requireAdminPageAction } from '@/lib/primitives/auth-guard'

export const dynamic = 'force-dynamic'

export default async function VerificationsAdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdminPageAction('review_verifications')
  return <>{children}</>
}
