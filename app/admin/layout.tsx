import { redirect } from 'next/navigation'
import { auth } from '@clerk/nextjs/server'
import { createServerSupabaseClient } from '@/lib/supabase-auth'
import { supabaseAdmin } from '@/lib/supabase'
import { isAdminPortalRole, normalizeRole } from '@/lib/state/rbac'
import { AdminSidebar } from '@/components/admin/admin-sidebar'
import { AdminHeader } from '@/components/admin/admin-header'
import { AdminClientLayout } from './client-layout'

export const dynamic = 'force-dynamic'

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const { userId } = await auth()

  if (!userId) {
    redirect('/sign-in')
  }

  const client = supabaseAdmin || (await createServerSupabaseClient())
  const { data: profile } = await client
    .from('profiles')
    .select('user_type, role')
    .eq('clerk_id', userId)
    .single()

  const canonicalRole = profile ? normalizeRole(profile.role, profile.user_type) : 'patient'

  if (!profile || !isAdminPortalRole(canonicalRole)) {
    redirect('/dashboard')
  }

  return (
    <AdminClientLayout>
      <div className="min-h-screen bg-gray-50">
        <AdminHeader />
        <div className="flex">
          <AdminSidebar />
          <main className="flex-1 p-8">
            <div className="max-w-7xl mx-auto">
              {children}
            </div>
          </main>
        </div>
      </div>
    </AdminClientLayout>
  )
}
