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

export interface AutosaveConflict {
  serverVersion: number
  status?: string
  message: string
}

interface UseAutosaveOptions {
  enabled?: boolean
  delay?: number
  onSave?: (draftId: string) => void
  onError?: (error: Error) => void
  onConflict?: (conflict: AutosaveConflict) => void
  onReloadDraft?: (draft: Record<string, unknown>) => void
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
    onConflict,
    onReloadDraft,
  } = options

  const [isSaving, setIsSaving] = useState(false)
  const [lastSaved, setLastSaved] = useState<Date | null>(null)
  const [draftId, setDraftId] = useState<string | null>(null)
  const [draftVersion, setDraftVersion] = useState<number>(0)
  const [conflict, setConflict] = useState<AutosaveConflict | null>(null)

  const lastSavedDataRef = useRef<string>('')
  const draftVersionRef = useRef<number>(0)
  const hasConflictRef = useRef<boolean>(false)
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

  const reloadLatestDraft = useCallback(async () => {
    if (!data.articleId) return null
    try {
      const response = await fetch(
        `/api/admin/articles/autosave?articleId=${encodeURIComponent(data.articleId)}`
      )
      if (!response.ok || !mountedRef.current) return null
      const { draft } = await response.json()
      if (draft && mountedRef.current) {
        setDraftId(draft.id)
        if (typeof draft.draft_version === 'number') {
          draftVersionRef.current = draft.draft_version
          setDraftVersion(draft.draft_version)
        }
        if (draft.updated_at) {
          setLastSaved(new Date(draft.updated_at))
        }
        hasConflictRef.current = false
        setConflict(null)
        if (onReloadDraft) {
          onReloadDraft(draft)
        }
      }
      return draft ?? null
    } catch (error) {
      console.error('Failed to reload latest draft:', error)
      return null
    }
  }, [data.articleId, onReloadDraft])

  const save = useCallback(async (dataToSave: AutosaveData) => {
    // Pause autosaving while an unresolved version conflict exists (prevents stale overwrites)
    if (hasConflictRef.current) {
      return
    }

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
        if (response.status === 409) {
          // NEVER silently bump draftVersionRef on 409; pause autosave and require explicit reload/merge
          const conflictInfo: AutosaveConflict = {
            serverVersion:
              typeof errPayload.currentVersion === 'number'
                ? errPayload.currentVersion
                : draftVersionRef.current,
            status: typeof errPayload.status === 'string' ? errPayload.status : undefined,
            message:
              errPayload.error ||
              'A newer version exists on the server. Reload the latest draft before saving.',
          }
          hasConflictRef.current = true
          setConflict(conflictInfo)
          if (onConflict) {
            onConflict(conflictInfo)
          }
          toast.error(conflictInfo.message, {
            duration: 6000,
            position: 'bottom-right',
          })
          return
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
  }, [onSave, onError, onConflict])

  const saveNow = useCallback(() => {
    if (hasConflictRef.current) {
      toast.error('Resolve the version conflict by reloading the latest draft before saving.')
      return
    }
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current)
    }
    void save(data)
  }, [data, save])

  useEffect(() => {
    if (!enabled || !debouncedData.content || hasConflictRef.current) {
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
    conflict,
    reloadLatestDraft,
    saveNow,
  }
}
