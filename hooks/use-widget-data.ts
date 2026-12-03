import { useState, useEffect, useCallback, useRef } from 'react'
import type { WidgetDataResult } from '@/lib/widgets/types'

interface UseWidgetDataOptions<T> {
  fetchFn: () => Promise<T>
  refreshInterval?: number
  enabled?: boolean
}

export function useWidgetData<T = unknown>({
  fetchFn,
  refreshInterval,
  enabled = true,
}: UseWidgetDataOptions<T>): WidgetDataResult<T> {
  const [data, setData] = useState<T | undefined>()
  const [error, setError] = useState<Error | undefined>()
  const [isLoading, setIsLoading] = useState(true)
  const fetchFnRef = useRef(fetchFn)
  const isLoadingRef = useRef(isLoading)
  const mountedRef = useRef(true)
  const reqSeqRef = useRef(0)

  useEffect(() => {
    fetchFnRef.current = fetchFn
  }, [fetchFn])

  useEffect(() => {
    isLoadingRef.current = isLoading
  }, [isLoading])

  const fetchData = useCallback(async () => {
    if (!enabled) return
    const seq = ++reqSeqRef.current

    try {
      if (mountedRef.current) setIsLoading(true)
      const result = await fetchFnRef.current()
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setData(result)
      setError(undefined)
    } catch (err) {
      if (!mountedRef.current || seq !== reqSeqRef.current) return
      setError(err instanceof Error ? err : new Error('Failed to fetch data'))
    } finally {
      if (mountedRef.current && seq === reqSeqRef.current) {
        setIsLoading(false)
      }
    }
  }, [enabled])

  useEffect(() => {
    mountedRef.current = true
    void fetchData()

    let interval: ReturnType<typeof setInterval> | undefined
    if (refreshInterval && enabled) {
      interval = setInterval(() => {
        if (mountedRef.current && !isLoadingRef.current) {
          void fetchData()
        }
      }, refreshInterval)
    }

    return () => {
      mountedRef.current = false
      if (interval) {
        clearInterval(interval)
      }
    }
  }, [fetchData, refreshInterval, enabled])

  return {
    data,
    error,
    isLoading,
    refetch: fetchData,
  }
}
