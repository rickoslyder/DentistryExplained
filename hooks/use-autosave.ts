import { useEffect, useRef, useCallback, useState } from 'react'
import { useDebounce } from 'use-debounce'
import { toast } from 'sonner'

interface AutosaveData {
  articleId?: string | null
  title?: string
  slug?: string
  content?: string
  excerpt?: string
  seo_title?: string
  seo_description?: string
  category_id?: string | null
  tags?: string[]
  featured?: boolean
  featured_image?: string | null
  reading_time?: number
  difficulty_level?: string
  metadata?: Record<string, unknown>
}

interface UseAutosaveOptions {
  enabled?: boolean
  delay?: number
  onSave?: (draftId: string) => void
  onError?: (error: Error) => void
}

export function useAutosave(
  data: AutosaveData,
  options: UseAutosaveOptions = {}
) {
  const {
    enabled = true,
    delay = 3000,
    onSave,
    onError,
  } = options

  const [isSaving, setIsSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [draftVersion, setDraftVersion] = useState<number>(0)

  const lastSavedDataRef = useRef<string>('')
  const draftVersionRef = useRef<number>(0)
  const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const abortControllerRef = useRef<AbortController | null>(null)
  const requestSeqRef = useRef<number>(0)
  const mountedRef = useRef<boolean>(true)

  const [debouncedData] = useDebounce(data, delay)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [])

  const save = useCallback(async (dataToSave: AutosaveData) => {
    const dataString = JSON.stringify(dataToSave)
    if (dataString === lastSavedDataRef.current) {
      return
    }

    // Abort any superseded in-flight autosave request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }

    const controller = new AbortController()
    abortControllerRef.current = controller
    const seq = ++requestSeqRef.current

    if (mountedRef.current) {
      setIsSaving(true)
    }

    try {
      const response = await fetch('/api/admin/articles/autosave', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ...dataToSave,
          expectedVersion: draftVersionRef.current,
        }),
        signal: controller.signal,
      })

      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return
      }

      if (!response.ok) {
        const errPayload = await response.json().catch(() => ({}))
        if (response.status === 409 && typeof errPayload.currentVersion === 'number') {
          draftVersionRef.current = errPayload.currentVersion
          setDraftVersion(errPayload.currentVersion)
        }
        throw new Error(errPayload.error || 'Failed to autosave')
      }

      const result = await response.json()
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return
      }

      if (typeof result.draftVersion === 'number') {
        draftVersionRef.current = result.draftVersion
        setDraftVersion(result.draftVersion)
      }
      setDraftId(result.draftId)
      setLastSaved(new Date())
      lastSavedDataRef.current = dataString

      if (onSave) {
        onSave(result.draftId)
      }

      toast.success('Draft saved', {
        duration: 2000,
        position: 'bottom-right',
      })
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return
      }
      if (!mountedRef.current || seq !== requestSeqRef.current) {
        return
      }

      console.error('Autosave error:', error)
      if (onError) {
        onError(error instanceof Error ? error : new Error('Failed to autosave'))
      }

      toast.error('Failed to save draft', {
        duration: 3000,
        position: 'bottom-right',
      })
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setIsSaving(false)
      }
    }
  }, [onSave, onError])

  const saveNow = useCallback(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }
    void save(data)
  }, [data, save])

  useEffect(() => {
    if (!enabled || !debouncedData.content) {
      return
    }

    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }

    saveTimeoutRef.current = setTimeout(() => {
      void save(debouncedData)
    }, 100)

    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current)
      }
    }
  }, [debouncedData, enabled, save])

  useEffect(() => {
    if (!data.articleId) return

    const controller = new AbortController()
    const loadDraft = async () => {
      try {
        const response = await fetch(
          `/api/admin/articles/autosave?articleId=${encodeURIComponent(data.articleId!)}`,
          { signal: controller.signal }
        )
        if (!response.ok || controller.signal.aborted || !mountedRef.current) return
        const { draft } = await response.json()
        if (draft && !controller.signal.aborted && mountedRef.current) {
          setDraftId(draft.id)
          if (typeof draft.draft_version === 'number') {
            draftVersionRef.current = draft.draft_version
            setDraftVersion(draft.draft_version)
          }
          if (draft.updated_at) {
            setLastSaved(new Date(draft.updated_at))
          }
        }
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return
        console.error('Failed to load draft:', error)
      }
    }

    void loadDraft()
    return () => controller.abort()
  }, [data.articleId])

  return {
    isSaving,
    lastSaved,
    draftId,
    draftVersion,
    saveNow,
  }
}
