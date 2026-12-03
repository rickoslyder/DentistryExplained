/**
 * Single-owner sanitization, URL/filename validation, magic-byte & polyglot sniffing,
 * CSS allowlist sanitization, PostgREST filter escaping, CSV formula neutralization,
 * and safe property lookup primitives.
 */

import DOMPurify from 'isomorphic-dompurify'
import {
  MEDIA_MIME_ALLOWED_EXTS,
  SECURITY_LIMITS,
  getCanonicalExtensionForMime,
  isAllowedEmbedHost,
  isAllowedLinkScheme,
  isAllowedMediaMime,
  isAllowedVerificationMime,
} from '@/lib/state/security-policy'
import type { AllowedMediaMime } from '@/lib/state/security-policy'

// ============================================================================
// Prototype-Safe Own Property Lookup
// ============================================================================

export function safeOwnGet<T>(
  record: Readonly<Record<string, T>> | null | undefined,
  key: string
): T | undefined {
  if (!record || typeof record !== 'object') return undefined
  if (!Object.prototype.hasOwnProperty.call(record, key)) return undefined
  return record[key]
}

// ============================================================================
// HTML Escaping & Reentrant DOMPurify Sanitization
// ============================================================================

export function escapeHtmlText(text: string): string {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#x27;')
}

const ARTICLE_ALLOWED_TAGS = [
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'p', 'br', 'hr',
  'strong', 'b', 'em', 'i', 'u', 's', 'del', 'ins', 'mark',
  'ul', 'ol', 'li',
  'blockquote', 'q', 'cite',
  'pre', 'code', 'kbd', 'samp', 'var',
  'a', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
  'div', 'span',
  'sup', 'sub',
  'details', 'summary',
]

const USER_ALLOWED_TAGS = [
  'p', 'br',
  'strong', 'b', 'em', 'i',
  'ul', 'ol', 'li',
  'blockquote',
  'a', 'code',
]

const EMAIL_ALLOWED_TAGS = [
  ...ARTICLE_ALLOWED_TAGS,
]

const STRICT_FORBIDDEN_TAGS = [
  'script', 'style', 'iframe', 'object', 'embed', 'svg', 'math',
  'form', 'input', 'textarea', 'select', 'button', 'link', 'meta', 'base', 'noscript',
]

// Matches https:, http:, mailto:, single-slash relative paths (not // or /\), or #fragment
const SAFE_URI_REGEXP = /^(?:(?:https?|mailto):|\/(?![/\\])|#)/i

export type HtmlSanitizeProfile = 'article' | 'user' | 'email' | 'strict'

const ALLOWED_EMAIL_CSS_PROPERTIES = new Set([
  'color',
  'background-color',
  'background',
  'font',
  'font-family',
  'font-size',
  'font-style',
  'font-weight',
  'font-variant',
  'line-height',
  'letter-spacing',
  'word-spacing',
  'text-align',
  'text-decoration',
  'text-indent',
  'text-transform',
  'vertical-align',
  'white-space',
  'word-break',
  'word-wrap',
  'overflow-wrap',
  'margin',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'border',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-color',
  'border-style',
  'border-width',
  'border-radius',
  'border-collapse',
  'border-spacing',
  'width',
  'min-width',
  'max-width',
  'height',
  'min-height',
  'max-height',
  'display',
  'table-layout',
  'list-style',
  'list-style-type',
  'opacity',
  'box-sizing',
])

const ALLOWED_CSS_FUNCTIONS = new Set(['rgb', 'rgba', 'hsl', 'hsla'])

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const CONTROL_CHAR_GLOBAL_RE = /[\u0000-\u001f\u007f]/g

/**
 * Decodes CSS backslash escapes (\HH[ \t\r\n\f]? and \<char>) and strips CSS comments
 * so escape-obfuscated attacks (\75rl(...), u\72 l(...), expr\65 ssion(...)) are always detected.
 */
export function decodeCssEscapes(rawCss: string): string {
  const withoutComments = rawCss.replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutComments
    .replace(/\\([0-9a-fA-F]{1,6})[ \t\r\n\f]?/g, (_match, hex: string) => {
      const cp = parseInt(hex, 16)
      if (!Number.isFinite(cp) || cp === 0 || cp > 0x10ffff) {
        return '\ufffd'
      }
      try {
        return String.fromCodePoint(cp)
      } catch {
        return '\ufffd'
      }
    })
    .replace(/\\([^\r\n\f])/g, '$1')
}

function isDangerousDecodedCssValue(decodedLower: string): boolean {
  if (
    decodedLower.includes('url(') ||
    /url\s*\(/i.test(decodedLower) ||
    decodedLower.includes('expression(') ||
    /expression\s*\(/i.test(decodedLower) ||
    decodedLower.includes('javascript:') ||
    decodedLower.includes('vbscript:') ||
    decodedLower.includes('data:') ||
    decodedLower.includes('@import') ||
    decodedLower.includes('behavior:') ||
    decodedLower.includes('-moz-binding')
  ) {
    return true
  }

  // Only allow safe color functions (rgb/rgba/hsl/hsla); reject all other CSS functions
  const fnRe = /([a-z_-][a-z0-9_-]*)\s*\(/gi
  let match: RegExpExecArray | null
  while ((match = fnRe.exec(decodedLower)) !== null) {
    if (!ALLOWED_CSS_FUNCTIONS.has(match[1].toLowerCase())) {
      return true
    }
  }
  return false
}

/**
 * Strict declaration allowlist sanitizer for inline email style attributes.
 * Rejects CSS backslash escapes, comments, unknown properties, and all dangerous CSS functions/URIs.
 */
export function sanitizeInlineEmailCss(rawCss: string): string {
  if (!rawCss || typeof rawCss !== 'string') return ''

  // Decode HTML entities that DOMPurify might have encoded in style attributes (e.g. &#92; or &amp;)
  const entityDecoded = rawCss
    .replace(/&#x([0-9a-f]+);?/gi, (_m, hex: string) => {
      const cp = parseInt(hex, 16)
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);?/g, (_m, dec: string) => {
      const cp = parseInt(dec, 10)
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })

  const declarations = entityDecoded.split(';')
  const safeDeclarations: string[] = []

  for (const decl of declarations) {
    const trimmed = decl.trim()
    if (!trimmed) continue

    const colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) continue

    const rawProp = trimmed.slice(0, colonIdx).trim()
    const rawVal = trimmed.slice(colonIdx + 1).trim()
    if (!rawProp || !rawVal) continue

    // Reject any backslash escape, CSS comment, or control char in raw property or value
    if (
      rawProp.includes('\\') ||
      rawVal.includes('\\') ||
      rawProp.includes('/*') ||
      rawVal.includes('/*') ||
      rawVal.includes('*/') ||
      CONTROL_CHAR_RE.test(rawProp) ||
      CONTROL_CHAR_RE.test(rawVal) ||
      /[<>`{}]/.test(rawVal)
    ) {
      continue
    }

    const prop = decodeCssEscapes(rawProp).trim().toLowerCase()
    if (!ALLOWED_EMAIL_CSS_PROPERTIES.has(prop)) {
      continue
    }

    const decodedValLower = decodeCssEscapes(rawVal).trim().toLowerCase()
    if (!decodedValLower || isDangerousDecodedCssValue(decodedValLower)) {
      continue
    }

    safeDeclarations.push(`${prop}: ${rawVal}`)
  }

  return safeDeclarations.join('; ')
}

function stripDangerousCssFromHtml(html: string): string {
  return html.replace(/\sstyle=(["'])([\s\S]*?)\1/gi, (_full, quote: string, css: string) => {
    const safeCss = sanitizeInlineEmailCss(css)
    if (!safeCss) {
      return ''
    }
    return ` style=${quote}${safeCss}${quote}`
  })
}

/**
 * Reentrant, stateless HTML sanitization using isomorphic-dompurify.
 * Never mutates global DOMPurify hooks.
 */
export function sanitizeHtmlSafe(
  dirty: string,
  profile: HtmlSanitizeProfile = 'article'
): string {
  if (typeof dirty !== 'string' || dirty.length === 0) {
    return ''
  }

  if (profile === 'strict') {
    return DOMPurify.sanitize(dirty, {
      ALLOWED_TAGS: [],
      ALLOWED_ATTR: [],
      KEEP_CONTENT: true,
    }).trim()
  }

  const allowedTags =
    profile === 'user'
      ? USER_ALLOWED_TAGS
      : profile === 'email'
        ? EMAIL_ALLOWED_TAGS
        : ARTICLE_ALLOWED_TAGS

  const allowedAttr =
    profile === 'user'
      ? ['href', 'title', 'cite']
      : profile === 'email'
        ? ['href', 'title', 'target', 'rel', 'src', 'alt', 'width', 'height', 'class', 'id', 'style', 'align', 'valign', 'bgcolor', 'color']
        : ['href', 'title', 'target', 'rel', 'src', 'alt', 'width', 'height', 'cite', 'class', 'id']

  let clean = DOMPurify.sanitize(dirty, {
    ALLOWED_TAGS: allowedTags,
    ALLOWED_ATTR: allowedAttr,
    FORBID_TAGS: STRICT_FORBIDDEN_TAGS,
    FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'onfocus', 'formaction', 'srcdoc'],
    ALLOW_DATA_ATTR: false,
    ALLOWED_URI_REGEXP: SAFE_URI_REGEXP,
    SANITIZE_DOM: true,
    KEEP_CONTENT: profile !== 'user',
  })

  if (profile === 'email') {
    clean = stripDangerousCssFromHtml(clean)
  }

  return clean
}

// ============================================================================
// URL Validation (Links, Images & Embeds)
// ============================================================================

/**
 * Validates a hyperlink URL for rendering in <a href> or MDX content.
 * Permits only canonical https:/http:/mailto: URLs or single-slash relative paths / #anchors.
 * Rejects javascript:, vbscript:, data:, protocol-relative //evil.com, and /\evil.com.
 */
export function validateSafeLinkUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return null

  // Reject protocol-relative and backslash authority tricks
  if (trimmed.startsWith('//') || trimmed.startsWith('\\') || trimmed.startsWith('/\\')) {
    return null
  }

  // Relative path or same-page anchor
  if (trimmed.startsWith('#') || (trimmed.startsWith('/') && !trimmed.includes('\\'))) {
    return trimmed
  }

  // Reject bare backslashes before parsing (browsers normalize \ to / in URLs)
  if (trimmed.includes('\\')) {
    return null
  }

  try {
    const parsed = new URL(trimmed)
    if (!isAllowedLinkScheme(parsed.protocol)) {
      return null
    }
    if (parsed.username || parsed.password) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Validates an image URL for rendering in <img src> or Next.js <Image src>.
 * Permits only canonical https:/http: URLs or single-slash relative paths.
 * Rejects javascript:, data:, vbscript:, mailto:, #anchors, protocol-relative //, and backslashes.
 */
export function validateSafeImageUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) return null
  if (trimmed.startsWith('//') || trimmed.startsWith('\\') || trimmed.startsWith('/\\') || trimmed.startsWith('#')) {
    return null
  }
  if (trimmed.startsWith('/') && !trimmed.includes('\\')) {
    return trimmed
  }
  if (trimmed.includes('\\')) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null
    }
    if (parsed.username || parsed.password) {
      return null
    }
    return parsed.toString()
  } catch {
    return null
  }
}

/**
 * Validates an iframe embed URL (strictly https: and allowlisted video hosts).
 */
export function validateSafeEmbedUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed) || trimmed.includes('\\')) {
    return null
  }

  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return null
    if (parsed.username || parsed.password) return null
    if (!isAllowedEmbedHost(parsed.hostname)) return null
    return parsed.toString()
  } catch {
    return null
  }
}

// ============================================================================
// Media Filename & Magic-Byte + Polyglot Validation
// ============================================================================

const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/
const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i

export type SafeFileNameResult =
  | { valid: true; fileName: string }
  | { valid: false; reason: string }

/**
 * Strictly validates a storage object filename against path traversal, symlinks,
 * null bytes, URL double-encoding, hidden dotfiles, and reserved names.
 */
export function validateSafeFileName(raw: string): SafeFileNameResult {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { valid: false, reason: 'Filename is required' }
  }

  let decoded: string
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    return { valid: false, reason: 'Malformed URL-encoded filename' }
  }

  if (
    decoded.length === 0 ||
    decoded.length > SECURITY_LIMITS.maxFileNameLength ||
    CONTROL_CHAR_RE.test(decoded) ||
    decoded.includes('%') ||
    decoded.includes('/') ||
    decoded.includes('\\') ||
    decoded.includes('..') ||
    decoded.startsWith('.')
  ) {
    return { valid: false, reason: 'Invalid or unsafe filename characters' }
  }

  if (!SAFE_FILENAME_RE.test(decoded)) {
    return { valid: false, reason: 'Filename contains disallowed characters' }
  }

  if (WINDOWS_RESERVED_RE.test(decoded)) {
    return { valid: false, reason: 'Reserved filename is not allowed' }
  }

  return { valid: true, fileName: decoded }
}

export function sanitizeContentDispositionFilename(name: string): string {
  const cleaned = String(name || 'download')
    .replace(/[\r\n"\\\/]/g, '_')
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .trim()
    .slice(0, 180)
  return cleaned.length > 0 && !cleaned.startsWith('.') ? cleaned : 'download'
}

export type DetectedMagicMime = AllowedMediaMime | 'image/svg+xml' | 'text/html' | null

function bytesToLatin1Sample(bytes: Uint8Array, maxHead = 65536, maxTail = 65536): string {
  if (bytes.byteLength <= maxHead + maxTail) {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1')
  }
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, maxHead).toString('latin1')
  const tail = Buffer.from(
    bytes.buffer,
    bytes.byteOffset + (bytes.byteLength - maxTail),
    maxTail
  ).toString('latin1')
  return `${head}\n${tail}`
}

const POLYGLOT_ACTIVE_HTML_RE =
  /<\s*(?:script|svg|iframe|object|embed|html|body|head|meta|link|style|math|!\s*doctype|\?\s*(?:php|xml))\b|javascript\s*:|vbscript\s*:|\bon(?:error|load|click|mouseover|focus)\s*=/i

const PDF_DANGEROUS_ACTION_RE =
  /\/(?:javascript|js|openaction|aa|launch|richmedia|xfa|embeddedfile)(?=[\s(<[/\r\n]|$)/i

/**
 * Detects HTML/SVG/Script/PHP polyglots embedded inside raster image headers/trailers
 * and active JavaScript/Launch/OpenAction markers inside PDFs (including #XX name hex escapes).
 */
export function containsActivePolyglotPayload(
  bytes: Uint8Array,
  detectedMime: AllowedMediaMime
): boolean {
  const sample = bytesToLatin1Sample(bytes)
  // Strip NUL padding so UTF-16/null-interleaved `<s\0c\0r\0i\0p\0t>` cannot evade scanning
  const collapsed = sample.replace(/\u0000+/g, '')

  if (detectedMime === 'application/pdf') {
    // Decode PDF name #XX hex escapes (e.g. /Java#53cript -> /JavaScript, /J#53 -> /JS)
    const pdfDecoded = collapsed.replace(/#([0-9a-fA-F]{2})/g, (_m, hex: string) =>
      String.fromCharCode(parseInt(hex, 16))
    )
    if (PDF_DANGEROUS_ACTION_RE.test(pdfDecoded)) {
      return true
    }
    return false
  }

  // Raster images (JPEG, PNG, GIF, WEBP): reject embedded HTML/SVG/script/PHP polyglots
  return POLYGLOT_ACTIVE_HTML_RE.test(collapsed)
}

/**
 * Inspects actual file header bytes (magic bytes) to determine true content type.
 * Explicitly identifies disguised SVG / XML / HTML payloads so they are always rejected.
 */
export function detectMagicMime(bytes: Uint8Array): DetectedMagicMime {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 4) {
    return null
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }

  // GIF: GIF87a or GIF89a
  if (
    bytes.byteLength >= 6 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return 'image/gif'
  }

  // WEBP: RIFF....WEBP
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }

  // PDF: %PDF-
  if (
    bytes.byteLength >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf'
  }

  // Check for text-based active payloads (SVG / XML / HTML / Script)
  const headSlice = bytes.subarray(0, Math.min(bytes.byteLength, 512))
  let headText = ''
  for (let i = 0; i < headSlice.length; i++) {
    headText += String.fromCharCode(headSlice[i])
  }
  const normalizedHead = headText.replace(/^\u00ef\u00bb\u00bf/, '').trimStart().toLowerCase()

  if (
    normalizedHead.startsWith('<svg') ||
    (normalizedHead.startsWith('<?xml') && normalizedHead.includes('<svg'))
  ) {
    return 'image/svg+xml'
  }

  if (
    normalizedHead.startsWith('<!doctype html') ||
    normalizedHead.startsWith('<html') ||
    normalizedHead.startsWith('<script') ||
    normalizedHead.startsWith('<iframe') ||
    normalizedHead.startsWith('<?xml')
  ) {
    return 'text/html'
  }

  return null
}

export type MediaUploadValidationResult =
  | {
      valid: true
      mime: AllowedMediaMime
      canonicalExtension: string
    }
  | {
      valid: false
      reason: string
      status: 400 | 413
    }

/**
 * Validates uploaded media/verification files against size caps, canonical MIME allowlist,
 * magic-byte verification, polyglot active-content scanning, and safe extension derivation.
 */
export function validateMediaUpload(opts: {
  bytes: Uint8Array
  declaredMime: string
  originalName: string
  maxBytes?: number
  verificationOnly?: boolean
}): MediaUploadValidationResult {
  const maxBytes = opts.maxBytes ?? SECURITY_LIMITS.mediaUploadBytes

  if (opts.bytes.byteLength === 0) {
    return { valid: false, reason: 'Uploaded file is empty', status: 400 }
  }
  if (opts.bytes.byteLength > maxBytes) {
    return {
      valid: false,
      reason: `File too large. Maximum size is ${Math.floor(maxBytes / (1024 * 1024))}MB`,
      status: 413,
    }
  }

  // Normalize non-standard image/jpg alias to image/jpeg
  const rawMime = (opts.declaredMime || '').trim().toLowerCase()
  const declaredMime = rawMime === 'image/jpg' ? 'image/jpeg' : rawMime

  const mimeAllowed = opts.verificationOnly
    ? isAllowedVerificationMime(declaredMime)
    : isAllowedMediaMime(declaredMime)

  if (!mimeAllowed) {
    return {
      valid: false,
      reason: 'Unsupported file type',
      status: 400,
    }
  }

  const detected = detectMagicMime(opts.bytes)
  if (!detected || detected === 'image/svg+xml' || detected === 'text/html') {
    return {
      valid: false,
      reason: 'File content failed magic-byte signature verification',
      status: 400,
    }
  }

  if (detected !== declaredMime) {
    return {
      valid: false,
      reason: 'File signature does not match declared MIME type',
      status: 400,
    }
  }

  // Reject polyglot files containing embedded HTML/SVG/Script or active PDF JavaScript/OpenAction
  if (containsActivePolyglotPayload(opts.bytes, detected)) {
    return {
      valid: false,
      reason: 'File contains disallowed active content or polyglot payload',
      status: 400,
    }
  }

  // If original filename has an extension, verify it is consistent with the verified MIME
  const trimmedName = (opts.originalName || '').trim()
  const lastDot = trimmedName.lastIndexOf('.')
  if (lastDot > 0) {
    const ext = trimmedName.slice(lastDot).toLowerCase()
    const allowedExts = MEDIA_MIME_ALLOWED_EXTS[detected]
    if (!allowedExts.includes(ext)) {
      return {
        valid: false,
        reason: 'File extension does not match verified file content',
        status: 400,
      }
    }
  }

  return {
    valid: true,
    mime: detected,
    canonicalExtension: getCanonicalExtensionForMime(detected),
  }
}

// ============================================================================
// PostgREST Filter Injection Escaping
// ============================================================================

const SAFE_COLUMN_NAME_RE = /^[a-z_][a-z0-9_]*$/

/**
 * Escapes user input before interpolating into a PostgREST `.or(...)` or `.ilike(...)` filter.
 * Strips ALL control characters (global /g), PostgREST logical delimiters, and escapes SQL LIKE wildcards.
 */
export function escapePostgrestFilterValue(input: string, maxLength = 100): string {
  if (typeof input !== 'string') return ''
  return input
    .trim()
    .slice(0, maxLength)
    .replace(CONTROL_CHAR_GLOBAL_RE, '')
    .replace(/[,()"'\\*;]/g, '')
    .replace(/%/g, '\\%')
    .replace(/_/g, '\\_')
    .trim()
}

/**
 * Builds a safe PostgREST `.or(...)` filter expression across validated column names.
 * Returns null if the sanitized query is empty.
 */
export function buildSafePostgrestIlikeOr(
  columns: readonly string[],
  rawQuery: string | null | undefined
): string | null {
  if (!rawQuery) return null
  const escaped = escapePostgrestFilterValue(rawQuery)
  if (escaped.length === 0) return null

  const safeCols = columns.filter((c) => SAFE_COLUMN_NAME_RE.test(c))
  if (safeCols.length === 0) {
    throw new Error('No valid column names provided for PostgREST filter')
  }

  return safeCols.map((col) => `${col}.ilike.%${escaped}%`).join(',')
}

// ============================================================================
// CSV Formula Injection Neutralization
// ============================================================================

const FORMULA_TRIGGER_RE = /^[\s]*[=+\-@]|^[\t\r\n]/

/**
 * Neutralizes spreadsheet formula injection (CSV/Excel DDE & formula evaluation)
 * by prefixing cells beginning with =, +, -, @, tab, or CR/LF with a single quote.
 */
export function neutralizeCsvCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  const str = typeof value === 'string' ? value : String(value)
  if (str.length === 0) return ''
  if (FORMULA_TRIGGER_RE.test(str)) {
    return `'${str}`
  }
  return str
}

export function neutralizeCsvRow<T extends Record<string, unknown>>(row: T): Record<string, unknown> {
  const safe: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(row)) {
    if (typeof val === 'string') {
      safe[key] = neutralizeCsvCell(val)
    } else {
      safe[key] = val
    }
  }
  return safe
}
