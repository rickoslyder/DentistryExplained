"use client"

import { useState, useCallback, useRef, useEffect } from 'react'
import { useUser } from '@clerk/nextjs'
import { toast } from 'sonner'
import { analytics } from '@/lib/analytics-enhanced'

interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  timestamp: Date
}

interface PageContext {
  title?: string
  category?: string
  content?: string
  url?: string
}

interface UseChatStreamOptions {
  initialMessages?: ChatMessage[]
  pageContext?: PageContext
  onError?: (error: Error) => void
}

export function useChatStream(options: UseChatStreamOptions = {}) {
  const { user } = useUser()
  const [messages, setMessages] = useState<ChatMessage[]>(options.initialMessages || [])
  const [isLoading, setIsLoading] = useState(false)
  const [sessionId, setSessionId] = useState<string | null>(null)
  const abortControllerRef = useRef<AbortController | null>(null)

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
    }
  }, [])

  const sendMessage = useCallback(async (content: string, useStreaming = true) => {
    if (!content.trim() || isLoading) return
    
    if (!user) {
      toast.error('Please sign in to use the chat')
      return
    }

    // Cancel any ongoing request
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }

    // Create new abort controller
    abortControllerRef.current = new AbortController()

    // Add user message
    const userMessage: ChatMessage = {
      id: crypto.randomUUID(),
      role: 'user',
      content,
      timestamp: new Date(),
    }
    
    setMessages(prev => [...prev, userMessage])
    setIsLoading(true)
    
    // Track chat message sent
    analytics.trackChatInteraction('message', sessionId || crypto.randomUUID(), {
      message_length: content.length,
      has_page_context: !!options.pageContext,
      page_context_title: options.pageContext?.title,
      page_context_category: options.pageContext?.category,
      is_new_session: !sessionId,
      message_number: messages.filter(m => m.role === 'user').length + 1,
    })

    // Prepare assistant message placeholder
    const assistantMessageId = crypto.randomUUID()
    const assistantMessage: ChatMessage = {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
      timestamp: new Date(),
    }
    
    setMessages(prev => [...prev, assistantMessage])

    try {
      const response = await fetch('/api/chat', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          message: content,
          sessionId,
          pageContext: options.pageContext,
          stream: useStreaming,
        }),
        signal: abortControllerRef.current.signal,
        credentials: 'include', // Include cookies for authentication
      })

      if (!response.ok) {
        throw new Error(`Chat API error: ${response.status}`)
      }

      // Handle streaming response
      if (useStreaming && response.body) {
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let accumulatedContent = ''
        let completedNormally = false

        // Get session ID from headers if available (avoid stale React closure for first message save)
        const newSessionId = response.headers.get('X-Session-Id')
        const activeSessionId = newSessionId || sessionId
        if (newSessionId) {
          setSessionId(newSessionId)
        }

        const startTime = Date.now()

        try {
          while (true) {
            if (abortControllerRef.current?.signal.aborted) {
              throw Object.assign(new Error('Stream aborted'), { name: 'AbortError' })
            }
            const { done, value } = await reader.read()

            if (done) {
              completedNormally = true
              break
            }

            const text = decoder.decode(value, { stream: true })
            accumulatedContent += text

            // Update the assistant message content
            setMessages(prev =>
              prev.map(msg =>
                msg.id === assistantMessageId
                  ? { ...msg, content: accumulatedContent }
                  : msg
              )
            )
          }
        } finally {
          if (!completedNormally) {
            await reader.cancel().catch(() => {})
          }
          try {
            reader.releaseLock()
          } catch {
            // Lock already released
          }
        }

        // Track successful response
        analytics.track('chat_response_received', {
          response_time_ms: Date.now() - startTime,
          response_length: accumulatedContent.length,
          session_id: activeSessionId,
          streaming: true,
        })

        // Save the assistant message to the database after streaming completes (using activeSessionId!)
        if (activeSessionId && accumulatedContent) {
          try {
            await fetch('/api/chat/messages', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
              },
              body: JSON.stringify({
                sessionId: activeSessionId,
                content: accumulatedContent,
                role: 'assistant',
              }),
              credentials: 'include', // Include cookies for authentication
            })
          } catch (saveError) {
            console.error('Failed to save assistant message:', saveError)
          }
        }
      } else {
        // Handle non-streaming response
        const responseText = await response.text()
        console.log('Raw response:', responseText) // Debug log
        
        try {
          const data = JSON.parse(responseText)
          console.log('Parsed data:', data) // Debug log
          
          // Extract the response content
          const responseContent = typeof data === 'string' ? data : (data.response || data)
          
          setMessages(prev => 
            prev.map(msg => 
              msg.id === assistantMessageId 
                ? { ...msg, content: responseContent }
                : msg
            )
          )
          
          if (data.sessionId) {
            setSessionId(data.sessionId)
          }
        } catch (parseError) {
          console.error('Failed to parse response:', parseError)
          // If parsing fails, use the raw text
          setMessages(prev => 
            prev.map(msg => 
              msg.id === assistantMessageId 
                ? { ...msg, content: responseText }
                : msg
            )
          )
        }
      }
    } catch (error) {
      // Remove the empty assistant message on error
      setMessages(prev => prev.filter(msg => msg.id !== assistantMessageId))
      const err = error instanceof Error ? error : new Error(String(error))
      
      if (err.name === 'AbortError') {
        console.log('Chat request was cancelled')
        analytics.track('chat_request_cancelled', {
          session_id: sessionId,
        })
      } else {
        console.error('Chat error:', error)
        toast.error('Failed to send message. Please try again.')
        options.onError?.(err)
        
        // Track chat error
        analytics.track('chat_error', {
          error_message: err.message || 'Unknown error',
          error_type: err.name || 'UnknownError',
          session_id: sessionId,
        })
      }
    } finally {
      setIsLoading(false)
      abortControllerRef.current = null
    }
  }, [user, sessionId, isLoading, options])

  const clearMessages = useCallback(() => {
    const messageCount = messages.length
    setMessages([])
    setSessionId(null)
    
    // Track chat cleared
    if (messageCount > 0) {
      analytics.track('chat_cleared', {
        message_count: messageCount,
        session_id: sessionId,
      })
    }
  }, [messages.length, sessionId])

  const cancelStream = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort()
    }
  }, [])

  const exportChat = useCallback(() => {
    const chatText = messages
      .map(msg => `${msg.role.toUpperCase()}: ${msg.content}`)
      .join('\n\n')
    
    const blob = new Blob([chatText], { type: 'text/plain' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `chat-export-${new Date().toISOString()}.txt`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
    
    // Track chat export
    analytics.trackChatInteraction('export', sessionId || '', {
      message_count: messages.length,
      export_size: blob.size,
      export_format: 'text',
    })
    
    toast.success('Chat exported successfully')
  }, [messages, sessionId])

  const loadChatHistory = useCallback(async (sessionIdToLoad: string) => {
    try {
      // Validate session ID format (UUID or legacy alphanumeric)
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
      const legacyIdRegex = /^[a-z0-9]{20,30}$/i
      
      if (!uuidRegex.test(sessionIdToLoad) && !legacyIdRegex.test(sessionIdToLoad)) {
        console.error('Invalid session ID format:', sessionIdToLoad)
        toast.error('Invalid session ID format')
        return
      }
      
      const response = await fetch(`/api/chat?sessionId=${sessionIdToLoad}`, {
        credentials: 'include', // Include cookies for authentication
      })
      
      if (!response.ok) {
        throw new Error('Failed to load chat history')
      }
      
      const data = await response.json()
      
      const loadedMessages: ChatMessage[] = data.messages.map((msg: any) => ({
        id: msg.id,
        role: msg.role,
        content: msg.content,
        timestamp: new Date(msg.created_at),
      }))
      
      setMessages(loadedMessages)
      setSessionId(sessionIdToLoad)
    } catch (error) {
      console.error('Failed to load chat history:', error)
      toast.error('Failed to load chat history')
    }
  }, [])

  return {
    messages,
    isLoading,
    sessionId,
    sendMessage,
    clearMessages,
    cancelStream,
    exportChat,
    loadChatHistory,
  }
}