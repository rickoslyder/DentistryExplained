import { requireAdminPageAction } from '@/lib/primitives/auth-guard'
import { DashboardClient } from './dashboard-client'

export const dynamic = 'force-dynamic'

export default async function AdminDashboard() {
  await requireAdminPageAction('read_dashboard')
  return <DashboardClient />
}