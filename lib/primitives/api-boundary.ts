/**
 * Single-owner API boundary primitives:
 * - Streaming bounded body reader via request.body.getReader()
 * - Prototype-pollution-safe JSON parsing
 * - AbortError -> HTTP 499 mapping
 * - Allowlisted CORS header construction (never '*' with credentials)
 * - Sanitized error envelopes backed by canonical API_ERROR_STATUS_MAP
 */

import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  API_ERROR_STATUS_MAP,
  SECURITY_LIMITS,
  getHttpStatusForErrorCode,
} from '@/lib/state/security-policy'
import type { ApiErrorCode } from '@/lib/state/security-policy'

// ============================================================================
// Typed Boundary Errors
// ============================================================================

export class PayloadTooLargeError extends Error {
  readonly code: ApiErrorCode = 'PAYLOAD_TOO_LARGE'
  readonly status: number = API_ERROR_STATUS_MAP.PAYLOAD_TOO_LARGE
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super(`Request body exceeds limit of ${maxBytes} bytes`)
    this.name = 'PayloadTooLargeError'
    this.maxBytes = maxBytes
  }
}

export class ClientClosedRequestError extends Error {
  readonly code: ApiErrorCode = 'CLIENT_CLOSED_REQUEST'
  readonly status: number = API_ERROR_STATUS_MAP.CLIENT_CLOSED_REQUEST

  constructor(message = 'Client aborted the request') {
    super(message)
    this.name = 'ClientClosedRequestError'
  }
}

export class InvalidJsonBodyError extends Error {
  readonly code: ApiErrorCode = 'BAD_REQUEST'
  readonly status: number = API_ERROR_STATUS_MAP.BAD_REQUEST

  constructor(message = 'Malformed JSON request body') {
    super(message)
    this.name = 'InvalidJsonBodyError'
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof ClientClosedRequestError) return true
  if (error instanceof Error) {
    return (
      error.name === 'AbortError' ||
      error.name === 'ResponseAborted' ||
      error.message === 'The operation was aborted.'
    )
  }
  if (typeof error === 'object' && error !== null && 'name' in error) {
    return (error as { name?: unknown }).name === 'AbortError'
  }
  return false
}

// ============================================================================
// Streaming Bounded Body Reader
// ============================================================================

/**
 * Incrementally reads a Request body using request.body.getReader(),
 * enforcing a hard byte cap regardless of Content-Length or chunked transfer encoding.
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number = SECURITY_LIMITS.jsonDefaultBytes
): Promise<Uint8Array> {
  if (request.signal?.aborted) {
    throw new ClientClosedRequestError()
  }

  // Fast-path check on Content-Length header (never trusted as sole guard)
  const contentLengthHeader = request.headers.get('content-length')
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(maxBytes)
    }
  }

  const body = request.body
  if (!body) {
    return new Uint8Array(0)
  }

  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  const signal = request.signal
  let onAbort: (() => void) | null = null
  let abortPromise: Promise<never> | null = null

  if (signal) {
    abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        void reader.cancel().catch(() => {})
        reject(new ClientClosedRequestError())
      }
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    // Prevent unhandled rejection if abort fires after normal completion
    abortPromise.catch(() => {})
  }

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {})
        throw new ClientClosedRequestError()
      }

      const readPromise = reader.read()
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise

      if (done) break
      if (!value || value.byteLength === 0) continue

      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new PayloadTooLargeError(maxBytes)
      }

      chunks.push(value)
    }
  } catch (error) {
    if (error instanceof PayloadTooLargeError || error instanceof ClientClosedRequestError) {
      throw error
    }
    if (isAbortError(error) || signal?.aborted) {
      throw new ClientClosedRequestError()
    }
    throw error
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort)
    }
    try {
      reader.releaseLock()
    } catch {
      // Lock already released
    }
  }

  const merged = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

export async function readBoundedText(
  request: Request,
  maxBytes: number = SECURITY_LIMITS.jsonDefaultBytes
): Promise<string> {
  const bytes = await readBoundedBytes(request, maxBytes)
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes)
}

// ============================================================================
// Prototype-Pollution-Safe JSON Parsing
// ============================================================================

const FORBIDDEN_JSON_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function stripDangerousKeys(value: unknown, depth = 0): unknown {
  if (depth > 32) {
    throw new InvalidJsonBodyError('JSON nesting depth limit exceeded')
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripDangerousKeys(item, depth + 1))
  }
  if (value !== null && typeof value === 'object') {
    const clean: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      if (FORBIDDEN_JSON_KEYS.has(key)) {
        continue
      }
      clean[key] = stripDangerousKeys((value as Record<string, unknown>)[key], depth + 1)
    }
    return clean
  }
  return value
}

export function safeJsonParse<T = unknown>(raw: string): T {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new InvalidJsonBodyError()
  }
  return stripDangerousKeys(parsed) as T
}

export async function readBoundedJson<T = unknown>(
  request: Request,
  maxBytes: number = SECURITY_LIMITS.jsonDefaultBytes
): Promise<T> {
  const text = await readBoundedText(request, maxBytes)
  if (text.trim().length === 0) {
    throw new InvalidJsonBodyError('Empty JSON request body')
  }
  return safeJsonParse<T>(text)
}

/**
 * Streaming bounded FormData reader backed by readBoundedBytes (`request.body.getReader()`),
 * enforcing a hard byte cap and maximum multipart part count without duplicating the buffer.
 */
export async function readBoundedFormData(
  request: Request,
  maxBytes: number = SECURITY_LIMITS.mediaUploadBytes + 64 * 1024,
  maxParts: number = SECURITY_LIMITS.maxMultipartParts
): Promise<FormData> {
  const contentType = request.headers.get('content-type')
  if (!contentType) {
    throw new InvalidJsonBodyError('Missing Content-Type header for form upload')
  }
  const bytes = await readBoundedBytes(request, maxBytes)
  // Zero-copy view over the underlying ArrayBuffer
  const zeroCopyView = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const boundedResponse = new Response(zeroCopyView, {
    headers: { 'content-type': contentType },
  })
  let formData: FormData
  try {
    formData = await boundedResponse.formData()
  } catch {
    throw new InvalidJsonBodyError('Malformed form data request body')
  }

  let partCount = 0
  for (const _entry of formData.entries()) {
    partCount += 1
    if (partCount > maxParts) {
      throw new PayloadTooLargeError(maxBytes)
    }
  }

  return formData
}

// ============================================================================
// Safe CORS Header Builder (Never '*' + Credentials)
// ============================================================================

const DEFAULT_PROD_ORIGINS = [
  'https://dentistry-explained.vercel.app',
  'https://dentistryexplained.co.uk',
  'https://www.dentistryexplained.co.uk',
]

const DEV_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
]

export function getAllowedCorsOrigins(): string[] {
  const origins = [...DEFAULT_PROD_ORIGINS]
  const configured = process.env.NEXT_PUBLIC_APP_URL
  if (configured) {
    try {
      origins.push(new URL(configured).origin)
    } catch {
      // Ignore malformed env URL
    }
  }
  if (process.env.NODE_ENV !== 'production') {
    origins.push(...DEV_ORIGINS)
  }
  return origins
}

export function resolveAllowedOrigin(
  originHeader: string | null | undefined,
  allowedOrigins: readonly string[] = getAllowedCorsOrigins()
): string | null {
  if (!originHeader || originHeader === '*') return null
  const trimmed = originHeader.trim()
  return allowedOrigins.includes(trimmed) ? trimmed : null
}

export function buildCorsHeaders(
  request: Request,
  allowedMethods: readonly string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedOrigins?: readonly string[]
): Record<string, string> {
  const origin = resolveAllowedOrigin(request.headers.get('origin'), allowedOrigins)
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': allowedMethods.join(', '),
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CSRF-Token, X-Requested-With',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  }

  if (origin) {
    headers['Access-Control-Allow-Origin'] = origin
    headers['Access-Control-Allow-Credentials'] = 'true'
  }

  return headers
}

export function handleCorsPreflight(
  request: Request,
  allowedMethods: readonly string[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']
): NextResponse {
  return new NextResponse(null, {
    status: 204,
    headers: buildCorsHeaders(request, allowedMethods),
  })
}

// ============================================================================
// Sanitized Error Response Envelope
// ============================================================================

export function createErrorResponse(
  code: ApiErrorCode,
  message: string,
  details?: unknown,
  requestId?: string
): NextResponse {
  const status = getHttpStatusForErrorCode(code)
  return NextResponse.json(
    {
      error: message,
      code,
      timestamp: new Date().toISOString(),
      ...(details !== undefined ? { details } : {}),
      ...(requestId ? { requestId } : {}),
    },
    { status }
  )
}

/**
 * Converts boundary / validation / abort / unexpected errors into a sanitized NextResponse.
 * Never leaks stack traces, SQL errors, or API keys.
 */
export function handleBoundaryError(
  error: unknown,
  context: string,
  requestId?: string
): NextResponse {
  if (error instanceof PayloadTooLargeError) {
    return createErrorResponse(
      'PAYLOAD_TOO_LARGE',
      `Request body exceeds maximum size of ${error.maxBytes} bytes`,
      { maxBytes: error.maxBytes },
      requestId
    )
  }

  if (isAbortError(error)) {
    return createErrorResponse('CLIENT_CLOSED_REQUEST', 'Request aborted by client', undefined, requestId)
  }

  if (error instanceof InvalidJsonBodyError) {
    return createErrorResponse('BAD_REQUEST', error.message, undefined, requestId)
  }

  if (error instanceof z.ZodError) {
    return createErrorResponse(
      'INVALID_INPUT',
      'Validation failed',
      error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message,
      })),
      requestId
    )
  }

  console.error(`[API Boundary Error:${context}]`, error instanceof Error ? error.message : 'Unknown error')
  return createErrorResponse('INTERNAL_ERROR', 'Internal server error', undefined, requestId)
}
