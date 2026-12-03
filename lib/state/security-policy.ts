/**
 * Canonical Security Policy Tables:
 * - Media MIME & extension allowlists (explicitly excluding image/svg+xml & HTML/JS)
 * - Safe URL scheme & video embed host allowlists
 * - Request body, import, rate-limit, and HTTP fetch bounds
 * - Canonical API error code -> HTTP status code taxonomy
 *
 * Pure Layer-0 module: zero I/O, 100% live-consumed at runtime and exported to Lean 4.
 */

export const KNOWN_MEDIA_MIMES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
  'image/svg+xml',
  'text/html',
  'application/javascript',
  'application/octet-stream',
] as const

export type KnownMediaMime = (typeof KNOWN_MEDIA_MIMES)[number]

export const ALLOWED_MEDIA_MIMES = [
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'application/pdf',
] as const

export type AllowedMediaMime = (typeof ALLOWED_MEDIA_MIMES)[number]

export const VERIFICATION_ALLOWED_MIMES = [
  'image/jpeg',
  'image/png',
  'application/pdf',
] as const

export type VerificationAllowedMime = (typeof VERIFICATION_ALLOWED_MIMES)[number]

export const MEDIA_MIME_CANONICAL_EXT: Readonly<Record<AllowedMediaMime, string>> = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'application/pdf': '.pdf',
}

export const MEDIA_MIME_ALLOWED_EXTS: Readonly<Record<AllowedMediaMime, readonly string[]>> = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
}

export const KNOWN_URL_SCHEMES = [
  'https:',
  'http:',
  'mailto:',
  'javascript:',
  'vbscript:',
  'data:',
  'file:',
  'blob:',
  'ftp:',
] as const

export type KnownUrlScheme = (typeof KNOWN_URL_SCHEMES)[number]

export const ALLOWED_LINK_SCHEMES = [
  'https:',
  'http:',
  'mailto:',
] as const

export type AllowedLinkScheme = (typeof ALLOWED_LINK_SCHEMES)[number]

export const ALLOWED_OUTBOUND_FETCH_SCHEMES = [
  'https:',
  'http:',
] as const

export type AllowedOutboundFetchScheme = (typeof ALLOWED_OUTBOUND_FETCH_SCHEMES)[number]

export const ALLOWED_EMBED_HOSTS = [
  'www.youtube.com',
  'youtube.com',
  'www.youtube-nocookie.com',
  'player.vimeo.com',
] as const

export const SECURITY_LIMITS = {
  jsonDefaultBytes: 256 * 1024, // 256 KiB
  chatMessageBytes: 50 * 1024, // 50 KiB
  webhookBytes: 256 * 1024, // 256 KiB
  articleImportBytes: 5 * 1024 * 1024, // 5 MiB
  mediaUploadBytes: 10 * 1024 * 1024, // 10 MiB
  maxImportArticles: 500,
  maxRateLimitEntries: 10_000,
  maxUniqueClientsTracked: 50_000,
  maxRedirects: 3,
  defaultFetchTimeoutMs: 10_000,
  maxOutboundResponseBytes: 10 * 1024 * 1024, // 10 MiB
  maxMultipartParts: 100,
  maxFileNameLength: 180,
} as const

export const API_ERROR_CODES = [
  'BAD_REQUEST',
  'INVALID_INPUT',
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PAYLOAD_TOO_LARGE',
  'UNPROCESSABLE_ENTITY',
  'RATE_LIMIT_EXCEEDED',
  'CLIENT_CLOSED_REQUEST',
  'INTERNAL_ERROR',
  'BAD_GATEWAY',
  'SERVICE_UNAVAILABLE',
] as const

export type ApiErrorCode = (typeof API_ERROR_CODES)[number]

export const API_ERROR_STATUS_MAP: Readonly<Record<ApiErrorCode, number>> = {
  BAD_REQUEST: 400,
  INVALID_INPUT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNPROCESSABLE_ENTITY: 422,
  RATE_LIMIT_EXCEEDED: 429,
  CLIENT_CLOSED_REQUEST: 499,
  INTERNAL_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
}

export function isAllowedMediaMime(mime: string): mime is AllowedMediaMime {
  const normalized = mime.trim().toLowerCase()
  return (ALLOWED_MEDIA_MIMES as readonly string[]).includes(normalized)
}

export function isAllowedVerificationMime(mime: string): mime is VerificationAllowedMime {
  const normalized = mime.trim().toLowerCase()
  return (VERIFICATION_ALLOWED_MIMES as readonly string[]).includes(normalized)
}

export function getCanonicalExtensionForMime(mime: AllowedMediaMime): string {
  return MEDIA_MIME_CANONICAL_EXT[mime]
}

export function isAllowedLinkScheme(scheme: string): scheme is AllowedLinkScheme {
  const normalized = scheme.trim().toLowerCase()
  return (ALLOWED_LINK_SCHEMES as readonly string[]).includes(normalized)
}

export function isAllowedOutboundScheme(scheme: string): scheme is AllowedOutboundFetchScheme {
  const normalized = scheme.trim().toLowerCase()
  return (ALLOWED_OUTBOUND_FETCH_SCHEMES as readonly string[]).includes(normalized)
}

export function isAllowedEmbedHost(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return (ALLOWED_EMBED_HOSTS as readonly string[]).includes(normalized)
}

export function getHttpStatusForErrorCode(code: ApiErrorCode): number {
  return API_ERROR_STATUS_MAP[code]
}
