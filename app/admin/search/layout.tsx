import { requireAdminPageAction } from '@/lib/primitives/auth-guard'

export const dynamic = 'force-dynamic'

export default async function AdminSearchLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdminPageAction('manage_articles')
  return <>{children}</>
}
