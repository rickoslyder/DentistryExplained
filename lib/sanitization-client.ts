import {
  escapeHtmlText,
  sanitizeHtmlSafe,
  validateSafeFileName,
  validateSafeLinkUrl,
} from '@/lib/primitives/sanitize'

export interface SanitizeOptions {
  allowedTags?: string[]
  allowedAttributes?: Record<string, string[]>
  allowDataAttributes?: boolean
  allowStyleAttributes?: boolean
  allowClassIdAttributes?: boolean
  stripIgnoreTag?: boolean
  stripIgnoreTagBody?: boolean
}

export function sanitizeHtml(
  dirty: string,
  options: SanitizeOptions = {}
): string {
  if (options.allowStyleAttributes) {
    return sanitizeHtmlSafe(dirty, 'email')
  }
  if (options.stripIgnoreTagBody) {
    return sanitizeHtmlSafe(dirty, 'user')
  }
  return sanitizeHtmlSafe(dirty, 'article')
}

export function sanitizeArticleContent(content: string): string {
  return sanitizeHtmlSafe(content, 'article')
}

export function sanitizeUserContent(content: string): string {
  return sanitizeHtmlSafe(content, 'user')
}

export function sanitizeEmailTemplate(content: string): string {
  return sanitizeHtmlSafe(content, 'email')
}

export function sanitizePlainText(text: string): string {
  return escapeHtmlText(text)
}

export function sanitizeJson(obj: unknown): unknown {
  if (typeof obj === 'string') {
    return sanitizePlainText(obj)
  }

  if (Array.isArray(obj)) {
    return obj.map(sanitizeJson)
  }

  if (obj !== null && typeof obj === 'object') {
    const sanitized: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(obj)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        continue
      }
      sanitized[sanitizePlainText(key)] = sanitizeJson(value)
    }
    return sanitized
  }

  return obj
}

export function htmlToPlainText(html: string): string {
  return sanitizeHtmlSafe(html, 'strict')
}

export function sanitizeFileName(fileName: string): string {
  const checked = validateSafeFileName(fileName)
  if (checked.valid) return checked.fileName
  return fileName
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/[._-]+$/, '')
    .substring(0, 180)
}

export function sanitizeUrl(url: string): string | null {
  const safe = validateSafeLinkUrl(url)
  if (!safe || safe.startsWith('/') || safe.startsWith('#') || safe.startsWith('mailto:')) {
    return null
  }
  try {
    const parsed = new URL(safe)
    const host = parsed.hostname.toLowerCase()
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '0.0.0.0' ||
      host === '[::1]' ||
      host.startsWith('192.168.') ||
      host.startsWith('10.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.endsWith('.local') ||
      host.endsWith('.internal')
    ) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}
