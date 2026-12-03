import { NextResponse } from 'next/server'
import { z } from 'zod'
import {
  API_ERROR_STATUS_MAP,
  getHttpStatusForErrorCode,
} from '@/lib/state/security-policy'
import type { ApiErrorCode } from '@/lib/state/security-policy'
import { isAbortError } from '@/lib/primitives/api-boundary'

export interface ApiError {
  error: string
  code: string
  details?: unknown
  requestId?: string
  timestamp: string
}

export class ApiErrors {
  static createError(
    message: string,
    code: ApiErrorCode | string,
    status?: number,
    details?: unknown,
    requestId?: string
  ): NextResponse<ApiError> {
    const resolvedStatus =
      status ??
      (Object.prototype.hasOwnProperty.call(API_ERROR_STATUS_MAP, code)
        ? getHttpStatusForErrorCode(code as ApiErrorCode)
        : 500)

    const error: ApiError = {
      error: message,
      code,
      timestamp: new Date().toISOString(),
      ...(details !== undefined && { details }),
      ...(requestId && { requestId }),
    }

    console.error(`[API Error] ${code}: ${message}`, {
      status: resolvedStatus,
      requestId,
      timestamp: error.timestamp,
    })

    return NextResponse.json(error, { status: resolvedStatus })
  }

  static badRequest(message: string = 'Bad request', details?: unknown, requestId?: string) {
    return this.createError(message, 'BAD_REQUEST', API_ERROR_STATUS_MAP.BAD_REQUEST, details, requestId)
  }

  static invalidInput(message: string = 'Invalid input', details?: unknown, requestId?: string) {
    return this.createError(message, 'INVALID_INPUT', API_ERROR_STATUS_MAP.INVALID_INPUT, details, requestId)
  }

  static missingField(field: string, requestId?: string) {
    return this.invalidInput(`Missing required field: ${field}`, { field }, requestId)
  }

  static fileTooLarge(maxLabel: string, requestId?: string) {
    return this.createError(
      `File exceeds maximum allowed size (${maxLabel})`,
      'PAYLOAD_TOO_LARGE',
      API_ERROR_STATUS_MAP.PAYLOAD_TOO_LARGE,
      { maxLabel },
      requestId
    )
  }

  static invalidFile(message: string = 'Invalid file', requestId?: string) {
    return this.invalidInput(message, undefined, requestId)
  }

  static unauthorized(message: string = 'Unauthorized', requestId?: string) {
    return this.createError(message, 'UNAUTHORIZED', API_ERROR_STATUS_MAP.UNAUTHORIZED, undefined, requestId)
  }

  static forbidden(message: string = 'Forbidden', requestId?: string) {
    return this.createError(message, 'FORBIDDEN', API_ERROR_STATUS_MAP.FORBIDDEN, undefined, requestId)
  }

  static notFound(resource: string = 'Resource', _context?: string, requestId?: string) {
    const label = resource.toLowerCase().includes('not found') ? resource : `${resource} not found`
    return this.createError(label, 'NOT_FOUND', API_ERROR_STATUS_MAP.NOT_FOUND, undefined, requestId)
  }

  static conflict(message: string = 'Conflict', details?: unknown, requestId?: string) {
    return this.createError(message, 'CONFLICT', API_ERROR_STATUS_MAP.CONFLICT, details, requestId)
  }

  static duplicate(resource: string, field: string, requestId?: string) {
    return this.conflict(`${resource} with this ${field} already exists`, { field }, requestId)
  }

  static payloadTooLarge(maxSize: number, requestId?: string) {
    return this.createError(
      `Request payload too large. Maximum size: ${maxSize} bytes`,
      'PAYLOAD_TOO_LARGE',
      API_ERROR_STATUS_MAP.PAYLOAD_TOO_LARGE,
      { maxSize },
      requestId
    )
  }

  static unprocessableEntity(message: string = 'Unprocessable entity', details?: unknown, requestId?: string) {
    return this.createError(
      message,
      'UNPROCESSABLE_ENTITY',
      API_ERROR_STATUS_MAP.UNPROCESSABLE_ENTITY,
      details,
      requestId
    )
  }

  static rateLimit(retryAfterSeconds: number, requestId?: string) {
    const response = this.createError(
      'Too many requests',
      'RATE_LIMIT_EXCEEDED',
      API_ERROR_STATUS_MAP.RATE_LIMIT_EXCEEDED,
      { retryAfter: retryAfterSeconds },
      requestId
    )
    response.headers.set('Retry-After', retryAfterSeconds.toString())
    return response
  }

  static clientClosed(requestId?: string) {
    return this.createError(
      'Request aborted by client',
      'CLIENT_CLOSED_REQUEST',
      API_ERROR_STATUS_MAP.CLIENT_CLOSED_REQUEST,
      undefined,
      requestId
    )
  }

  /**
   * Never leaks internal stack traces, SQL schema details, or API keys to clients.
   */
  static internal(error: unknown, context?: string, requestId?: string) {
    if (isAbortError(error)) {
      return this.clientClosed(requestId)
    }
    console.error(`[API Internal Error${context ? `:${context}` : ''}]`, error instanceof Error ? error.message : 'Unknown error')
    return this.createError(
      'Internal server error',
      'INTERNAL_ERROR',
      API_ERROR_STATUS_MAP.INTERNAL_ERROR,
      undefined,
      requestId
    )
  }

  static internalError(context: string, error?: unknown, requestId?: string) {
    return this.internal(error, context, requestId)
  }

  static badGateway(service: string = 'External service', requestId?: string) {
    return this.createError(
      `${service} is temporarily unavailable`,
      'BAD_GATEWAY',
      API_ERROR_STATUS_MAP.BAD_GATEWAY,
      undefined,
      requestId
    )
  }

  static externalService(_detail: string, service: string = 'External service', requestId?: string) {
    return this.badGateway(service, requestId)
  }

  static serviceUnavailable(reason: string = 'Service temporarily unavailable', requestId?: string) {
    return this.createError(
      reason,
      'SERVICE_UNAVAILABLE',
      API_ERROR_STATUS_MAP.SERVICE_UNAVAILABLE,
      undefined,
      requestId
    )
  }

  static fromDatabaseError(error: any, operation: string, requestId?: string): NextResponse<ApiError> {
    console.error(`Database error during ${operation}:`, error?.code || 'unknown')

    if (error?.code) {
      switch (error.code) {
        case '23505':
          return this.conflict('Resource already exists', undefined, requestId)
        case '23503':
          return this.badRequest('Invalid reference', undefined, requestId)
        case '23502':
          return this.badRequest('Missing required field', undefined, requestId)
        case '22P02':
          return this.badRequest('Invalid data format', undefined, requestId)
        case 'PGRST116':
          return this.notFound('Resource', operation, requestId)
        default:
          return this.internal(error, `database:${operation}`, requestId)
      }
    }

    return this.internal(error, `database:${operation}`, requestId)
  }

  static databaseError(error: any, operation: string = 'database', requestId?: string): NextResponse<ApiError> {
    return this.fromDatabaseError(error, operation, requestId)
  }

  static fromValidationError(error: any, requestId?: string): NextResponse<ApiError> {
    if (error?.issues && Array.isArray(error.issues)) {
      const details = error.issues.map((issue: any) => ({
        field: Array.isArray(issue.path) ? issue.path.join('.') : '',
        message: issue.message,
      }))
      return this.invalidInput('Validation failed', details, requestId)
    }

    return this.invalidInput('Invalid request data', undefined, requestId)
  }

  static validation(error: any, _context?: string, requestId?: string): NextResponse<ApiError> {
    return this.fromValidationError(error, requestId)
  }

  static validationError(error: any, requestId?: string): NextResponse<ApiError> {
    return this.fromValidationError(error, requestId)
  }

  static fromExternalError(service: string, error: any, requestId?: string): NextResponse<ApiError> {
    console.error(`External service error from ${service}:`, error?.status || error?.code || 'unknown')

    if (isAbortError(error)) {
      return this.clientClosed(requestId)
    }

    if (error?.code === 'ECONNREFUSED' || error?.code === 'ETIMEDOUT') {
      return this.badGateway(service, requestId)
    }

    if (error?.status) {
      switch (error.status) {
        case 401:
          return this.badGateway(service, requestId)
        case 403:
          return this.badGateway(service, requestId)
        case 404:
          return this.notFound(`${service} resource`, undefined, requestId)
        case 429: {
          const retryAfter = Number(error.headers?.['retry-after']) || 60
          return this.rateLimit(retryAfter, requestId)
        }
        case 502:
        case 503:
        case 504:
          return this.badGateway(service, requestId)
        default:
          return this.badGateway(service, requestId)
      }
    }

    return this.badGateway(service, requestId)
  }
}

export function getRequestId(request: Request): string {
  return (
    request.headers.get('x-request-id') ||
    `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`
  )
}

export const paginationSchema = z.object({
  limit: z.coerce.number().min(1).max(100).default(20),
  offset: z.coerce.number().min(0).default(0),
})

export function validateRequestBody<T>(
  body: unknown,
  schema: z.ZodSchema<T>,
  requestId?: string
): { data: T; error: null } | { data: null; error: NextResponse<ApiError> } {
  try {
    const data = schema.parse(body)
    return { data, error: null }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        data: null,
        error: ApiErrors.fromValidationError(error, requestId),
      }
    }
    return {
      data: null,
      error: ApiErrors.internal(error, 'validation', requestId),
    }
  }
}

export function validateQueryParams<T>(
  searchParams: URLSearchParams,
  schema: z.ZodSchema<T>,
  requestId?: string
): { data: T; error: null } | { data: null; error: NextResponse<ApiError> } {
  try {
    const params: Record<string, string> = {}
    searchParams.forEach((value, key) => {
      params[key] = value
    })

    const data = schema.parse(params)
    return { data, error: null }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return {
        data: null,
        error: ApiErrors.fromValidationError(error, requestId),
      }
    }
    return {
      data: null,
      error: ApiErrors.internal(error, 'query_validation', requestId),
    }
  }
}

export function mapDatabaseError(error: any, operation?: string, requestId?: string): NextResponse<ApiError> {
  return ApiErrors.fromDatabaseError(error, operation || 'database operation', requestId)
}
