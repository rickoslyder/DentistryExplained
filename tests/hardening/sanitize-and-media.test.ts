import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSafePostgrestIlikeOr,
  detectMagicMime,
  escapeHtmlText,
  escapePostgrestFilterValue,
  neutralizeCsvCell,
  neutralizeCsvRow,
  safeOwnGet,
  sanitizeContentDispositionFilename,
  sanitizeHtmlSafe,
  validateMediaUpload,
  validateSafeEmbedUrl,
  validateSafeFileName,
  validateSafeLinkUrl,
} from '@/lib/primitives/sanitize'
import { isAllowedMediaMime, isAllowedVerificationMime } from '@/lib/state/security-policy'

test('HTML sanitization strips XSS vectors across all profiles', () => {
  const payloads = [
    '<script>alert(1)</script><p>Safe</p>',
    '<img src=x onerror="alert(1)">',
    '<svg onload="alert(1)"><script>alert(2)</script></svg>',
    '<a href="javascript:alert(1)">Click</a>',
    '<a href="  JaVaScRiPt:alert(1)">Click</a>',
    '<a href="data:text/html,<script>alert(1)</script>">Click</a>',
    '<a href="//evil.com/phish">Protocol relative</a>',
    '<iframe src="https://evil.com"></iframe>',
    '<object data="evil.swf"></object>',
  ]

  for (const profile of ['article', 'user', 'email'] as const) {
    for (const payload of payloads) {
      const clean = sanitizeHtmlSafe(payload, profile)
      assert.doesNotMatch(clean, /<script/i, `script leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /onerror\s*=/i, `onerror leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /onload\s*=/i, `onload leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /javascript:/i, `javascript: leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /<svg/i, `svg leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /<iframe/i, `iframe leaked in ${profile}: ${clean}`)
      assert.doesNotMatch(clean, /<object/i, `object leaked in ${profile}: ${clean}`)
    }
  }

  // Email style CSS expression/url() injection is stripped
  const maliciousEmail = '<div style="background:url(javascript:alert(1)); color: red;">Hi</div>'
  const cleanEmail = sanitizeHtmlSafe(maliciousEmail, 'email')
  assert.doesNotMatch(cleanEmail, /javascript:/i)
  assert.doesNotMatch(cleanEmail, /url\s*\(/i)
  assert.match(cleanEmail, /Hi/)

  // Safe links preserved
  const safeHtml = '<p>See <a href="https://www.nhs.uk/conditions">NHS</a></p>'
  assert.match(sanitizeHtmlSafe(safeHtml, 'article'), /https:\/\/www\.nhs\.uk\/conditions/)
})

test('URL link & embed validators reject javascript:, data:, protocol-relative, and backslash URLs', () => {
  assert.equal(validateSafeLinkUrl('https://www.nhs.uk/dental'), 'https://www.nhs.uk/dental')
  assert.equal(validateSafeLinkUrl('http://example.com/a'), 'http://example.com/a')
  assert.equal(validateSafeLinkUrl('mailto:info@example.com'), 'mailto:info@example.com')
  assert.equal(validateSafeLinkUrl('/dental-problems/cavities'), '/dental-problems/cavities')
  assert.equal(validateSafeLinkUrl('#symptoms'), '#symptoms')

  const badLinks = [
    'javascript:alert(1)',
    'JAVASCRIPT:alert(1)',
    '  javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'file:///etc/passwd',
    '//evil.com/path',
    '/\\evil.com/path',
    '\\evil.com/path',
    'https://user:pass@evil.com',
    'https://evil.com/\nheader',
  ]
  for (const bad of badLinks) {
    assert.equal(validateSafeLinkUrl(bad), null, `should reject ${bad}`)
  }

  assert.equal(
    validateSafeEmbedUrl('https://www.youtube.com/embed/dQw4w9WgXcQ'),
    'https://www.youtube.com/embed/dQw4w9WgXcQ'
  )
  assert.equal(validateSafeEmbedUrl('http://www.youtube.com/embed/abc'), null)
  assert.equal(validateSafeEmbedUrl('https://evil.com/embed/abc'), null)
  assert.equal(validateSafeEmbedUrl('javascript:alert(1)'), null)
})

test('Media filename validation blocks path traversal, symlinks, double-encoding, and hidden files', () => {
  assert.deepEqual(validateSafeFileName('a1b2c3d4-uuid.png'), {
    valid: true,
    fileName: 'a1b2c3d4-uuid.png',
  })

  const badNames = [
    '',
    '../secret.png',
    '..%2fsecret.png',
    '%2e%2e%2fsecret.png',
    '%252e%252e%252fsecret.png',
    'dir/file.png',
    'dir\\file.png',
    '.env',
    '.htaccess',
    'file\u0000.png',
    'con.png',
    'aux.jpg',
    'file name with spaces.png',
    'a'.repeat(181) + '.png',
  ]
  for (const name of badNames) {
    const res = validateSafeFileName(name)
    assert.equal(res.valid, false, `should reject filename: ${JSON.stringify(name)}`)
  }

  assert.equal(sanitizeContentDispositionFilename('bad"\r\nX-Inject: 1.pdf'), 'bad___X-Inject_ 1.pdf')
})

test('Media upload magic-byte verification accepts real raster/PDF and rejects disguised SVG/HTML', () => {
  assert.equal(isAllowedMediaMime('image/svg+xml'), false)
  assert.equal(isAllowedVerificationMime('image/svg+xml'), false)
  assert.equal(isAllowedMediaMime('image/png'), true)

  const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])
  const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const gifBytes = new TextEncoder().encode('GIF89a\x01\x00\x01\x00')
  const webpBytes = new Uint8Array([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ])
  const pdfBytes = new TextEncoder().encode('%PDF-1.7\n1 0 obj')
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>')
  const xmlSvgBytes = new TextEncoder().encode('<?xml version="1.0"?><svg onload="alert(1)"/>')
  const htmlBytes = new TextEncoder().encode('<!DOCTYPE html><script>alert(1)</script>')

  assert.equal(detectMagicMime(pngBytes), 'image/png')
  assert.equal(detectMagicMime(jpegBytes), 'image/jpeg')
  assert.equal(detectMagicMime(gifBytes), 'image/gif')
  assert.equal(detectMagicMime(webpBytes), 'image/webp')
  assert.equal(detectMagicMime(pdfBytes), 'application/pdf')
  assert.equal(detectMagicMime(svgBytes), 'image/svg+xml')
  assert.equal(detectMagicMime(xmlSvgBytes), 'image/svg+xml')
  assert.equal(detectMagicMime(htmlBytes), 'text/html')

  // Valid PNG succeeds and returns canonical .png
  const ok = validateMediaUpload({
    bytes: pngBytes,
    declaredMime: 'image/png',
    originalName: 'tooth-chart.png',
  })
  assert.equal(ok.valid, true)
  if (ok.valid) {
    assert.equal(ok.canonicalExtension, '.png')
  }

  // Disguised SVG claiming image/png MUST fail
  const disguisedSvg = validateMediaUpload({
    bytes: svgBytes,
    declaredMime: 'image/png',
    originalName: 'harmless.png',
  })
  assert.equal(disguisedSvg.valid, false)

  // Real PNG with .svg or .html extension MUST fail
  const badExt = validateMediaUpload({
    bytes: pngBytes,
    declaredMime: 'image/png',
    originalName: 'payload.svg',
  })
  assert.equal(badExt.valid, false)

  // Oversized file returns 413
  const oversized = validateMediaUpload({
    bytes: pngBytes,
    declaredMime: 'image/png',
    originalName: 'a.png',
    maxBytes: 4,
  })
  assert.equal(oversized.valid, false)
  if (!oversized.valid) {
    assert.equal(oversized.status, 413)
  }
})

test('PostgREST filter escaper prevents .or() clause injection', () => {
  const injection = 'tooth%,role.eq.admin,id.neq.0'
  const escaped = escapePostgrestFilterValue(injection)
  assert.doesNotMatch(escaped, /[,()]/)
  assert.equal(escaped.includes('\\%'), true)

  const orExpr = buildSafePostgrestIlikeOr(['title', 'content'], injection)
  assert.ok(orExpr)
  // Must contain exactly 2 comma-separated clauses (title & content), never injected clauses
  assert.equal(orExpr.split(',').length, 2)

  // Empty/punctuation-only query returns null
  assert.equal(buildSafePostgrestIlikeOr(['title'], ',,,()'), null)
})

test('CSV formula neutralization prefixes spreadsheet formula triggers', () => {
  assert.equal(neutralizeCsvCell('=CMD|\' /C calc\'!A0'), "'=CMD|' /C calc'!A0")
  assert.equal(neutralizeCsvCell('+1+1'), "'+1+1")
  assert.equal(neutralizeCsvCell('-2+3'), "'-2+3")
  assert.equal(neutralizeCsvCell('@SUM(A1:A2)'), "'@SUM(A1:A2)")
  assert.equal(neutralizeCsvCell('\t=1+1'), "'\t=1+1")
  assert.equal(neutralizeCsvCell('Normal dental title'), 'Normal dental title')

  const row = neutralizeCsvRow({ title: '=HYPERLINK("http://evil")', views: 42 })
  assert.equal(row.title, '\'=HYPERLINK("http://evil")')
  assert.equal(row.views, 42)
})

test('safeOwnGet blocks Object.prototype lookup and escapeHtmlText escapes entities', () => {
  const dict: Record<string, string> = { userName: 'Alice' }
  assert.equal(safeOwnGet(dict, 'userName'), 'Alice')
  assert.equal(safeOwnGet(dict, 'toString'), undefined)
  assert.equal(safeOwnGet(dict, 'constructor'), undefined)
  assert.equal(safeOwnGet(dict, '__proto__'), undefined)
  assert.equal(escapeHtmlText('<img src="x" onerror=\'a\'>&'), '&lt;img src=&quot;x&quot; onerror=&#x27;a&#x27;&gt;&amp;')
})
