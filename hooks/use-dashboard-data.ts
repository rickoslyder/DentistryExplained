"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import { useUser } from "@clerk/nextjs"

interface DashboardStats {
  articlesRead: number
  readingTimeMinutes: number
  bookmarksCount: number
  articlesCompleted: number
  currentStreak: number
  progress: number
}

interface RecentArticle {
  slug: string
  title: string | null
  category: string | null
  lastReadAt: string
  timeAgo: string
}

interface ProfessionalStats {
  verificationStatus: 'pending' | 'approved' | 'rejected'
  patientsEducated: number
  materialsDownloaded: number
  practiceViews: number
}

export function useDashboardData() {
  const { user, isLoaded } = useUser()
  const [stats, setStats] = useState<DashboardStats>({
    articlesRead: 0,
    readingTimeMinutes: 0,
    bookmarksCount: 0,
    articlesCompleted: 0,
    currentStreak: 0,
    progress: 0
  })
  const [recentReading, setRecentReading] = useState<RecentArticle[]>([])
  const [professionalStats, setProfessionalStats] = useState<ProfessionalStats | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const abortControllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)

  const fetchDashboardData = useCallback(async () => {
    if (!user) return

    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
    const controller = new AbortController()
    abortControllerRef.current = controller

    setIsLoading(true)
    try {
      const response = await fetch('/api/dashboard/stats', {
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
        },
        signal: controller.signal,
      })

      if (!response.ok) {
        throw new Error('Failed to fetch dashboard stats')
      }

      const data = await response.json()
      if (!mountedRef.current || controller.signal.aborted) return

      setStats(data.stats)

      const formattedReading = (data.recentReading || []).map((article: any) => ({
        ...article,
        timeAgo: getTimeAgo(new Date(article.lastReadAt)),
      }))
      setRecentReading(formattedReading)

      if (data.professionalStats) {
        setProfessionalStats(data.professionalStats)
      }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return
      if (!mountedRef.current) return
      console.error("Error fetching dashboard data:", error)
      setStats({
        articlesRead: 0,
        readingTimeMinutes: 0,
        bookmarksCount: 0,
        articlesCompleted: 0,
        currentStreak: 0,
        progress: 0,
      })
      setRecentReading([])
    } finally {
      if (mountedRef.current && !controller.signal.aborted) {
        setIsLoading(false)
      }
    }
  }, [user])

  useEffect(() => {
    mountedRef.current = true
    if (isLoaded && user) {
      void fetchDashboardData()
    }
    return () => {
      mountedRef.current = false
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [isLoaded, user, fetchDashboardData])

  return {
    stats,
    recentReading,
    professionalStats,
    isLoading,
    refetch: fetchDashboardData
  }
}

function getTimeAgo(date: Date): string {
  const seconds = Math.floor((new Date().getTime() - date.getTime()) / 1000)
  
  let interval = seconds / 31536000
  if (interval > 1) return Math.floor(interval) + " years ago"
  
  interval = seconds / 2592000
  if (interval > 1) return Math.floor(interval) + " months ago"
  
  interval = seconds / 86400
  if (interval > 1) return Math.floor(interval) + " days ago"
  
  interval = seconds / 3600
  if (interval > 1) return Math.floor(interval) + " hours ago"
  
  interval = seconds / 60
  if (interval > 1) return Math.floor(interval) + " minutes ago"
  
  return "just now"
}