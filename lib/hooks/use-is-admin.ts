"use client"

import { useEffect, useState } from 'react'
import { useUser } from '@clerk/nextjs'
import { isAdminPortalRole, normalizeRole } from '@/lib/state/rbac'

export function useIsAdmin() {
  const { user, isLoaded } = useUser()
  const [isAdmin, setIsAdmin] = useState(false)
  const [isLoading, setIsLoading] = useState(true)

  useEffect(() => {
    const controller = new AbortController()
    let active = true

    async function checkAdminStatus() {
      if (!isLoaded || !user) {
        if (active) {
          setIsAdmin(false)
          setIsLoading(false)
        }
        return
      }

      try {
        const userType = typeof user.publicMetadata?.userType === 'string'
          ? user.publicMetadata.userType
          : undefined
        const userRole = typeof user.publicMetadata?.role === 'string'
          ? user.publicMetadata.role
          : undefined

        const canonicalRole = normalizeRole(userRole, userType)
        if (isAdminPortalRole(canonicalRole)) {
          if (active) {
            setIsAdmin(true)
            setIsLoading(false)
          }
          return
        }

        const response = await fetch('/api/admin/check', {
          signal: controller.signal,
        })
        if (!active || controller.signal.aborted) return

        if (response.ok) {
          const data = await response.json()
          if (active && !controller.signal.aborted) {
            setIsAdmin(data.isAdmin === true)
          }
        } else if (active) {
          setIsAdmin(false)
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return
        if (active) {
          setIsAdmin(false)
        }
      } finally {
        if (active) {
          setIsLoading(false)
        }
      }
    }

    void checkAdminStatus()
    return () => {
      active = false
      controller.abort()
    }
  }, [user, isLoaded])

  return { isAdmin, isLoading }
}
