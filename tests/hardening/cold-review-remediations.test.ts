import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { NextRequest, NextResponse } from 'next/server'

import {
  safeSerializeMdx,
  sanitizeMdxArticleContent,
} from '@/lib/primitives/mdx-safe'
import {
  buildExistingProfileSyncUpdate,
  buildNewProfileSyncInsert,
  syncUserProfile,
} from '@/lib/clerk-supabase-sync'
import {
  isPrivateOrReservedIp,
  parseAndValidateOutboundUrl,
  pinnedNodeFetch,
  safeFetch,
  SsrfBlockedError,
  ResponseTooLargeError,
} from '@/lib/primitives/http-safe'
import { evaluateAdminAccess } from '@/lib/primitives/auth-guard'
import {
  canApplyAutosave,
  canTransitionArticleStatus,
  canRoleReviewVerification,
  canTransitionVerification,
  canTransitionModeration,
  normalizeArticleStatus,
  normalizeVerificationStatus,
  normalizeModerationStatus,
} from '@/lib/state/workflows'
import {
  sanitizeHtmlSafe,
  sanitizeInlineEmailCss,
  escapePostgrestFilterValue,
  sanitizeContentDispositionFilename,
  validateMediaUpload,
  validateSafeEmbedUrl,
  validateSafeLinkUrl,
} from '@/lib/primitives/sanitize'
import {
  createRateLimiter,
  extractClientKey,
} from '@/lib/rate-limiter'
import {
  readBoundedBytes,
  readBoundedFormData,
  ClientClosedRequestError,
  PayloadTooLargeError,
} from '@/lib/primitives/api-boundary'
import {
  isValidConsentFormId,
  generateConsentFormPDF,
} from '@/lib/pdf/consent-forms'
import {
  isValidEducationMaterialId,
  generateEducationMaterialPDF,
} from '@/lib/pdf/education-materials'
import { performanceMetrics } from '@/lib/performance-metrics'
import { isClerkInternalPath } from '@/lib/primitives/middleware-matchers'
import {
  auditLeanSource,
  auditTsSource,
  auditCiElanPinning,
  auditLeanAxiomAuditIntegrity,
} from '@/scripts/check_architecture_ratchets.mjs'

const REPO_ROOT = process.cwd()

// ============================================================================
// [C-1] MDX SSR RCE + Stored XSS + Unrestricted <iframe>
// ============================================================================

test('[C-1] MDX safe compiler neutralizes JS expressions, ESM, event handlers, spreads, bad links & iframes while preserving dental components', async () => {
  const maliciousMdx = `
import fs from "node:fs"
export const leaked = process.env.CLERK_SECRET_KEY

# Article Heading

Inline eval: Hello {1 + 2} and {process.env.SECRET} and {(function(){ return 42 })()}

<Alert type="warning" title={process.env.SECRET} onClick={() => alert(1)}>
  Safe warning text
</Alert>

<div {...process.env} dangerouslySetInnerHTML={{ __html: "<img src=x onerror=alert(1)>" }}>
  Div content
</div>

<script>alert(1)</script>
<iframe src="https://evil.example/phish" />
<VideoEmbed url="https://evil.example/tracker" title="Evil" />
[Click me](javascript:void(0))
[Data link](data:text/html,<script>alert(1)</script>)
`

  const sanitized = sanitizeMdxArticleContent(maliciousMdx)
  assert.ok(!sanitized.includes('import fs'), 'ESM import must be stripped')
  assert.ok(!sanitized.includes('export const'), 'ESM export must be stripped')
  assert.ok(!sanitized.includes('process.env'), 'JS expressions referencing process.env must be stripped')
  assert.ok(!sanitized.includes('dangerouslySetInnerHTML'), 'dangerouslySetInnerHTML must be stripped')
  assert.ok(!sanitized.toLowerCase().includes('<script'), '<script> must be stripped')
  assert.ok(!sanitized.toLowerCase().includes('javascript:'), 'javascript: links must be stripped')

  const serialized = await safeSerializeMdx(maliciousMdx)
  const compiled = serialized.compiledSource
  assert.ok(!compiled.includes('node:fs'), 'Compiled MDX must not contain ESM import')
  assert.ok(!compiled.includes('process.env'), 'Compiled MDX must not evaluate process.env')
  assert.ok(!compiled.includes('1 + 2'), 'Compiled MDX must not evaluate {1 + 2}')
  assert.ok(!compiled.includes('onClick'), 'Compiled MDX must strip event handler props')
  assert.ok(!compiled.includes('evil.example'), 'Compiled MDX must strip disallowed iframe/VideoEmbed origins')
  assert.ok(!compiled.includes('javascript:'), 'Compiled MDX must strip javascript: hrefs')
  assert.ok(!compiled.includes('dangerouslySetInnerHTML'), 'Compiled MDX must strip dangerouslySetInnerHTML')

  // Legitimate dental MDX components & safe links MUST continue to compile cleanly
  const legitimateMdx = `
# Root Canal Guide

See [NHS guidance](https://www.nhs.uk/conditions/root-canal-treatment/).

<Alert type="info" title="Clinical Note">
  Always consult your dentist.
</Alert>

<VideoEmbed url="https://www.youtube.com/embed/dQw4w9WgXcQ" title="Brushing Technique" />

<CostTable costs={[{ item: "Band 1 Exam", cost: "£26.80", nhs: true }]} />
`
  const safeSerialized = await safeSerializeMdx(legitimateMdx)
  assert.ok(safeSerialized.compiledSource.includes('CostTable'), 'CostTable component preserved')
  assert.ok(safeSerialized.compiledSource.includes('VideoEmbed'), 'Allowlisted VideoEmbed preserved')
  assert.ok(safeSerialized.compiledSource.includes('youtube.com/embed/dQw4w9WgXcQ'), 'Allowlisted YouTube embed URL preserved')
  assert.ok(safeSerialized.compiledSource.includes('nhs.uk'), 'Safe external link preserved')

  // Verify link & embed validators backing SafeAnchor / SafeIframe / SafeVideoEmbed
  assert.equal(validateSafeLinkUrl('javascript:alert(1)'), null)
  assert.equal(validateSafeLinkUrl('https://www.nhs.uk/'), 'https://www.nhs.uk/')
  assert.equal(validateSafeEmbedUrl('https://evil.example/embed'), null)
  assert.equal(
    validateSafeEmbedUrl('https://www.youtube.com/embed/dQw4w9WgXcQ'),
    'https://www.youtube.com/embed/dQw4w9WgXcQ'
  )

  // Verify SafeIframe & SafeVideoEmbed enforce sandbox and referrerPolicy in single-owner registry
  const safeCompSrc = fs.readFileSync(path.join(REPO_ROOT, 'lib/mdx-safe-components.tsx'), 'utf8')
  assert.ok(safeCompSrc.includes('sandbox="allow-scripts allow-same-origin allow-presentation"'))
  assert.ok(safeCompSrc.includes('referrerPolicy="strict-origin-when-cross-origin"'))
})

// ============================================================================
// [C-2] Role Demotion Reversal via Clerk publicMetadata + Webhook Sync
// ============================================================================

test('[C-2] Clerk webhook sync NEVER escalates or overwrites authoritative Supabase role/user_type', async () => {
  const staleClerkPayload = {
    id: 'clerk_demoted_admin',
    emailAddresses: [{ emailAddress: 'former-admin@example.com' }],
    firstName: 'Former',
    lastName: 'Admin',
    imageUrl: 'https://img.clerk.com/avatar.png',
    publicMetadata: {
      role: 'admin' as const,
      userType: 'professional' as const,
    },
  }

  // Pure update helper MUST NOT include role or user_type
  const updatePayload = buildExistingProfileSyncUpdate(staleClerkPayload, '2026-01-01T00:00:00.000Z')
  assert.equal('role' in updatePayload, false)
  assert.equal('user_type' in updatePayload, false)
  assert.equal(updatePayload.email, 'former-admin@example.com')

  // Pure insert helper MUST always force least-privilege patient/user even if publicMetadata claims admin
  const insertPayload = buildNewProfileSyncInsert(staleClerkPayload)
  assert.equal(insertPayload.role, 'user')
  assert.equal(insertPayload.user_type, 'patient')

  // Live syncUserProfile against mocked Supabase client: demoted admin stays role='user'
  const dbRow: Record<string, unknown> = {
    id: 'prof-1',
    clerk_id: 'clerk_demoted_admin',
    email: 'old@example.com',
    role: 'user',
    user_type: 'patient',
  }
  let capturedUpdate: Record<string, unknown> | null = null

  const mockDbClient = {
    from: () => ({
      select: () => ({
        eq: () => ({
          single: async () => ({ data: { ...dbRow }, error: null }),
        }),
      }),
      update: (payload: Record<string, unknown>) => {
        capturedUpdate = payload
        Object.assign(dbRow, payload)
        return {
          eq: async () => ({ error: null }),
        }
      },
      insert: () => {
        throw new Error('Should not insert when profile exists')
      },
    }),
  }

  const synced = await syncUserProfile(staleClerkPayload, mockDbClient as never)
  assert.equal(synced.success, true)
  const updateObj = capturedUpdate as Record<string, unknown> | null
  assert.ok(updateObj !== null)
  assert.equal('role' in updateObj, false)
  assert.equal('user_type' in updateObj, false)
  assert.equal(dbRow.role, 'user')
  assert.equal(dbRow.user_type, 'patient')

  // Brand-new profile creation ignores forged publicMetadata.role='admin'
  let capturedInsert: Record<string, unknown> | null = null
  const mockNewDbClient = {
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          single: async () =>
            capturedInsert
              ? { data: { id: 'prof-2', ...capturedInsert }, error: null }
              : { data: null, error: { code: 'PGRST116' } },
        }),
      }),
      insert: (payload: Record<string, unknown> | Array<Record<string, unknown>>) => {
        if (table === 'profiles') {
          capturedInsert = Array.isArray(payload) ? payload[0] : payload
        }
        return Promise.resolve({ data: null, error: null })
      },
    }),
  }

  const created = await syncUserProfile(staleClerkPayload, mockNewDbClient as never)
  assert.equal(created.success, true)
  const insertObj = capturedInsert as Record<string, unknown> | null
  assert.ok(insertObj !== null)
  assert.equal(insertObj.role, 'user')
  assert.equal(insertObj.user_type, 'patient')
})

// ============================================================================
// [H-1] safeFetch Redirect Credential Leakage, POST->GET, Private Host & Fail-Closed allowedHosts
// ============================================================================

test('[H-1] safeFetch fails closed on empty allowedHosts, strips credentials on cross-origin/downgrade redirects, rewrites POST->GET on 301/302/303, and never carries allowConfiguredPrivateHost across redirects', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }]

  // 1. Empty allowedHosts MUST fail closed
  await assert.rejects(
    () =>
      safeFetch('https://api.openai.com/v1/models', {
        allowedHosts: [],
        dnsResolver: publicDns,
      }),
    (err: unknown) => err instanceof SsrfBlockedError
  )

  // 2. Cross-origin 302 redirect from POST: strips sensitive headers + body/content headers and rewrites POST->GET
  const seenRequests: Array<{ url: string; method?: string; headers: Headers; body?: BodyInit | null }> = []
  const redirectFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    seenRequests.push({
      url,
      method: init?.method,
      headers: new Headers(init?.headers),
      body: init?.body,
    })
    if (seenRequests.length === 1) {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://other-origin.example/target' },
      })
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  }

  const res = await safeFetch('https://origin-a.example/submit', {
    method: 'POST',
    body: JSON.stringify({ secret: 'payload' }),
    headers: {
      Authorization: 'Bearer sk-secret',
      Cookie: 'session=abc',
      'Proxy-Authorization': 'Basic xyz',
      'x-api-key': 'k1',
      'api-key': 'k2',
      'x-goog-api-key': 'k3',
      'Content-Type': 'application/json',
      'X-Custom-Safe': 'keep-me',
    },
    dnsResolver: publicDns,
    fetchImpl: redirectFetch,
  })
  assert.equal(res.status, 200)
  assert.equal(seenRequests.length, 2)
  assert.equal(seenRequests[0].method, 'POST')
  assert.equal(seenRequests[1].method, 'GET')
  assert.equal(seenRequests[1].body, undefined)
  for (const forbidden of [
    'authorization',
    'cookie',
    'proxy-authorization',
    'x-api-key',
    'api-key',
    'x-goog-api-key',
    'content-type',
    'content-length',
  ]) {
    assert.equal(
      seenRequests[1].headers.get(forbidden),
      null,
      `Cross-origin redirect must strip header '${forbidden}'`
    )
  }
  assert.equal(seenRequests[1].headers.get('x-custom-safe'), 'keep-me')

  // 3. allowConfiguredPrivateHost MUST NOT carry across redirect to metadata IP 169.254.169.254
  const privRedirectFetch: typeof fetch = async () =>
    new Response(null, {
      status: 302,
      headers: { location: 'http://169.254.169.254/latest/meta-data/' },
    })

  await assert.rejects(
    () =>
      safeFetch('http://litellm.internal:4000/v1/chat', {
        allowHttp: true,
        allowConfiguredPrivateHost: true,
        allowedHosts: ['litellm.internal'],
        dnsResolver: async () => [{ address: '10.0.0.5', family: 4 }],
        fetchImpl: privRedirectFetch,
      }),
    (err: unknown) => err instanceof SsrfBlockedError
  )

  // 4. Same-host HTTPS -> HTTP downgrade redirect strips sensitive headers
  const downgradeReqs: Headers[] = []
  const downgradeFetch: typeof fetch = async (_input, init) => {
    downgradeReqs.push(new Headers(init?.headers))
    if (downgradeReqs.length === 1) {
      return new Response(null, {
        status: 301,
        headers: { location: 'http://downgrade.example/v2' },
      })
    }
    return new Response('ok', { status: 200 })
  }

  await safeFetch('https://downgrade.example/v1', {
    allowHttp: true,
    headers: { Authorization: 'Bearer secret', Cookie: 'sid=1', 'x-api-key': 'secret' },
    dnsResolver: publicDns,
    fetchImpl: downgradeFetch,
  })
  assert.equal(downgradeReqs.length, 2)
  assert.equal(downgradeReqs[1].get('authorization'), null)
  assert.equal(downgradeReqs[1].get('cookie'), null)
  assert.equal(downgradeReqs[1].get('x-api-key'), null)
})

// ============================================================================
// [H-2] pinnedNodeFetch Socket Isolation, Streaming Byte Cap, and Mid-Body Abort
// ============================================================================

test('[H-2] pinnedNodeFetch isolates connections (no globalAgent keep-alive reuse), enforces maxResponseBytes, and aborts mid-body deterministically', async () => {
  const seenSockets = new Set<unknown>()
  let releaseStall: () => void = () => {}
  let notifyStallHeadersSent: () => void = () => {}
  const stallHeadersSent = new Promise<void>((resolve) => {
    notifyStallHeadersSent = resolve
  })

  const server = http.createServer((req, res) => {
    seenSockets.add(req.socket)
    if (req.url === '/ok') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/large') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' })
      const chunk = Buffer.alloc(4096, 0x41)
      for (let i = 0; i < 16; i++) {
        res.write(chunk)
      }
      res.end()
      return
    }
    if (req.url === '/stall') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('partial')
      notifyStallHeadersSent?.()
      releaseStall = () => {
        if (!res.writableEnded) res.end()
      }
      req.on('close', () => {
        releaseStall?.()
      })
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  try {
    const pinned = [{ address: '127.0.0.1', family: 4 }]

    // 1. Two consecutive calls MUST establish 2 distinct TCP sockets (no globalAgent keep-alive reuse)
    const ac1 = new AbortController()
    const r1 = await pinnedNodeFetch(
      new URL(`http://pinned-host.example:${port}/ok`),
      pinned,
      { method: 'GET' },
      ac1.signal,
      1024 * 1024
    )
    assert.equal(await r1.text(), '{"ok":true}')

    const ac2 = new AbortController()
    const r2 = await pinnedNodeFetch(
      new URL(`http://pinned-host.example:${port}/ok`),
      pinned,
      { method: 'GET' },
      ac2.signal,
      1024 * 1024
    )
    assert.equal(await r2.text(), '{"ok":true}')
    assert.equal(seenSockets.size, 2, 'Each pinnedNodeFetch must use an isolated non-keepalive connection')

    // 2. Oversized streaming response MUST reject with ResponseTooLargeError
    const acLarge = new AbortController()
    const rLarge = await pinnedNodeFetch(
      new URL(`http://pinned-host.example:${port}/large`),
      pinned,
      { method: 'GET' },
      acLarge.signal,
      2048
    )
    await assert.rejects(
      () => rLarge.arrayBuffer(),
      (err: unknown) => err instanceof ResponseTooLargeError
    )

    // 3. Mid-body AbortSignal MUST reject deterministically without hanging
    const acStall = new AbortController()
    const rStall = await pinnedNodeFetch(
      new URL(`http://pinned-host.example:${port}/stall`),
      pinned,
      { method: 'GET' },
      acStall.signal,
      1024 * 1024
    )
    const bodyPromise = rStall.text()
    await stallHeadersSent
    acStall.abort(new Error('deterministic-mid-body-abort'))
    await assert.rejects(() => bodyPromise)
  } finally {
    releaseStall?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})

// ============================================================================
// [H-3] IPv6 Transitional / Non-Canonical & Shorthand IPv4 SSRF Classifier Bypasses
// ============================================================================

test('[H-3] SSRF classifier blocks ALL IPv6 transitional/non-canonical/6to4/NAT64/Teredo/discard and shorthand/octal/hex IPv4 bypasses', () => {
  const blockedIps = [
    '::127.0.0.1',
    '::a9fe:a9fe',
    '::ffff:0:127.0.0.1',
    '::ffff:0:a9fe:a9fe',
    '2002:7f00:0001::1',
    '2002:a9fe:a9fe::1',
    '100::1',
    '0:0:0:0:0:ffff:169.254.169.254',
    '0:0:0:0:0:ffff:127.0.0.1',
    '0::ffff:127.0.0.1',
    '0:0::ffff:7f00:1',
    '::0:ffff:7f00:1',
    '0::1',
    '0:0::1',
    '::0:1',
    '::0:0',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::127.0.0.1',
    '2001::1',
    '2001:db8::1',
    'fec0::1',
    '127.1',
    '127.0.1',
    '127.0x0.0.1',
    '0x7f.0.0.1',
    '0177.0.0.1',
    '169.254.43518',
    '2130706433',
  ]

  for (const ip of blockedIps) {
    assert.equal(isPrivateOrReservedIp(ip), true, `Expected IP '${ip}' to be blocked`)
  }

  const blockedUrls = [
    'http://[::127.0.0.1]/',
    'http://[::a9fe:a9fe]/latest/meta-data/',
    'http://[::ffff:0:127.0.0.1]/',
    'http://[::ffff:0:a9fe:a9fe]/',
    'http://[2002:7f00:0001::1]/',
    'http://[2002:a9fe:a9fe::1]/',
    'http://[100::1]/',
    'http://[0:0:0:0:0:ffff:169.254.169.254]/',
    'http://[0::ffff:127.0.0.1]/',
    'http://[0:0::1]/',
    'http://[64:ff9b::127.0.0.1]/',
    'http://[64:ff9b:1::127.0.0.1]/',
    'http://127.1/',
    'http://127.0.1/',
    'http://127.0x0.0.1/',
    'http://0x7f.0.0.1/',
    'http://0177.0.0.1/',
    'http://169.254.43518/',
  ]

  for (const u of blockedUrls) {
    assert.throws(
      () => parseAndValidateOutboundUrl(u, { allowHttp: true }),
      (err: unknown) => err instanceof SsrfBlockedError,
      `Expected URL '${u}' to throw SsrfBlockedError`
    )
  }

  // Legitimate public IPs and URLs remain permitted
  assert.equal(isPrivateOrReservedIp('93.184.216.34'), false)
  assert.equal(isPrivateOrReservedIp('2606:2800:220:1:248:1893:25c8:1946'), false)
  assert.equal(parseAndValidateOutboundUrl('https://api.openai.com/v1/models').hostname, 'api.openai.com')
})

// ============================================================================
// [H-4] Admin SSR Page RBAC
// ============================================================================

test('[H-4] Action-level RBAC denies moderators/editors restricted admin sections and AST ratchet enforces requireAdminPageAction on server admin pages', () => {
  const moderator = { role: 'moderator', user_type: 'patient' }
  const editor = { role: 'editor', user_type: 'patient' }
  const admin = { role: 'admin', user_type: 'patient' }

  // Moderator cannot access users, analytics, settings, articles, media, glossary, email templates, verifications
  for (const forbidden of [
    'manage_users',
    'view_analytics',
    'manage_settings',
    'manage_articles',
    'manage_media',
    'manage_glossary',
    'manage_email_templates',
    'review_verifications',
  ] as const) {
    assert.equal(evaluateAdminAccess('user_mod', moderator, forbidden).allowed, false)
  }
  assert.equal(evaluateAdminAccess('user_mod', moderator, 'moderate_comments').allowed, true)
  assert.equal(evaluateAdminAccess('user_mod', moderator, 'read_dashboard').allowed, true)

  // Editor cannot access users, analytics, settings, email templates, verifications, or delete articles
  for (const forbidden of [
    'manage_users',
    'view_analytics',
    'manage_settings',
    'manage_email_templates',
    'review_verifications',
    'delete_articles',
  ] as const) {
    assert.equal(evaluateAdminAccess('user_ed', editor, forbidden).allowed, false)
  }
  assert.equal(evaluateAdminAccess('user_ed', editor, 'manage_articles').allowed, true)
  assert.equal(evaluateAdminAccess('user_admin', admin, 'manage_users').allowed, true)

  // AST ratchet catches unguarded server admin page
  const violations = auditTsSource(
    'app/admin/unprotected/page.tsx',
    'export default async function Page() { return <div>Secret Users</div> }'
  )
  assert.ok(violations.some((v) => v.includes('[admin-ssr-page-rbac]')))
})

// ============================================================================
// [H-5] Runtime Workflow State Machines & CAS Enforcement
// ============================================================================

test('[H-5] Runtime workflow state machines fail closed on unknown statuses and routes wire CAS predicates', () => {
  assert.equal(normalizeArticleStatus('bogus'), null)
  assert.equal(normalizeArticleStatus(null), null)
  assert.equal(normalizeVerificationStatus('bogus'), null)
  assert.equal(normalizeModerationStatus('bogus'), null)

  assert.equal(canTransitionArticleStatus('published', 'draft'), false)
  assert.equal(canTransitionArticleStatus('archived', 'published'), false)
  assert.equal(canApplyAutosave('archived', 1, 1).allowed, false)
  assert.equal(canApplyAutosave('draft', 2, 1).allowed, false)
  assert.equal(normalizeVerificationStatus('verified'), 'approved')
  assert.equal(canTransitionVerification('approved', 'rejected'), false)
  assert.equal(canTransitionModeration('rejected', 'approved'), false)
  assert.equal(canRoleReviewVerification('moderator', 'pending', 'approved'), false)

  // Verify runtime routes wire fail-closed state machine checks & CAS predicates
  const autosaveSrc = fs.readFileSync(path.join(REPO_ROOT, 'app/api/admin/articles/autosave/route.ts'), 'utf8')
  assert.ok(autosaveSrc.includes('normalizeArticleStatus'))
  assert.ok(autosaveSrc.includes('canApplyAutosave'))

  const usersIdSrc = fs.readFileSync(path.join(REPO_ROOT, 'app/api/admin/users/[id]/route.ts'), 'utf8')
  assert.ok(usersIdSrc.includes('canRoleReviewVerification'))
  assert.ok(usersIdSrc.includes(".eq('verification_status'"))

  const commentsSrc = fs.readFileSync(path.join(REPO_ROOT, 'app/api/admin/comments/route.ts'), 'utf8')
  assert.ok(commentsSrc.includes('canRoleModerateComment'))
  assert.ok(commentsSrc.includes(".eq('status'"))

  const reportsSrc = fs.readFileSync(path.join(REPO_ROOT, 'app/api/admin/comments/reports/route.ts'), 'utf8')
  assert.ok(reportsSrc.includes('canRoleModerateComment'))
  assert.ok(reportsSrc.includes(".eq('status'"))
})

// ============================================================================
// [H-6] Unauthenticated Glossary Analytics & Emergency Audit Endpoints
// ============================================================================

test('[H-6] Glossary analytics, glossary generate, and emergency audit GET enforce canonical fail-closed requireAdminAction', () => {
  for (const route of [
    'app/api/glossary/analytics/route.ts',
    'app/api/glossary/generate/route.ts',
    'app/api/emergency/audit/route.ts',
  ]) {
    const violations = auditTsSource(
      route,
      'export async function GET() { return Response.json({ leaked: true }) }'
    )
    assert.ok(
      violations.some((v) => v.includes('[admin-route-requires-auth-guard]')),
      `Expected ${route} unguarded GET to fail ratchet`
    )

    const actualSrc = fs.readFileSync(path.join(REPO_ROOT, route), 'utf8')
    assert.deepEqual(auditTsSource(route, actualSrc), [], `Actual ${route} must pass all ratchets`)
  }
})

// ============================================================================
// [H-7] Email CSS Backslash Escape & Exfiltration Sanitizer
// ============================================================================

test('[H-7] Email CSS sanitizer blocks backslash hex escapes, expression(), url(), @import, and entity-encoded escapes while keeping safe styles', () => {
  const maliciousStyles = [
    'background-image: \\75rl(https://evil.example/track.png)',
    'background-image: u\\72 l(https://evil.example/track.png)',
    'width: expr\\65 ssion(alert(1))',
    'background: \\000075\\000072\\00006c(javascript:alert(1))',
    'behavior: url(xss.htc)',
    'color: red; /* comment */ background: url(https://evil.example)',
  ]

  for (const css of maliciousStyles) {
    const cleaned = sanitizeInlineEmailCss(css)
    assert.ok(!/url\s*\(/i.test(cleaned), `Must strip url() from: ${css} -> ${cleaned}`)
    assert.ok(!/expression\s*\(/i.test(cleaned), `Must strip expression() from: ${css} -> ${cleaned}`)
    assert.ok(!/evil\.example/i.test(cleaned), `Must strip external URL from: ${css} -> ${cleaned}`)
    assert.ok(!cleaned.includes('\\'), `Must strip backslashes from: ${css} -> ${cleaned}`)
  }

  // Entity-encoded backslash inside HTML style attribute
  const entityPayload = '<div style="background-image: &#92;75rl(https://evil.example/pixel.gif)">Hi</div>'
  const cleanHtml = sanitizeHtmlSafe(entityPayload, 'email')
  assert.ok(!cleanHtml.includes('evil.example'), `Entity-encoded CSS escape must be stripped: ${cleanHtml}`)
  assert.ok(!cleanHtml.includes('75rl'), `Escaped url() token must be stripped: ${cleanHtml}`)

  // Safe inline email CSS preserved
  const safeHtml = '<p style="color: #1e293b; font-size: 16px; padding: 8px 12px; background-color: rgb(255, 255, 255)">Welcome</p>'
  const preserved = sanitizeHtmlSafe(safeHtml, 'email')
  assert.ok(preserved.includes('color:#1e293b') || preserved.includes('color: #1e293b'))
  assert.ok(preserved.includes('font-size:16px') || preserved.includes('font-size: 16px'))
})

// ============================================================================
// [M-1] Lean 4 Lexer 4 Confirmed Bypasses
// ============================================================================

test('[M-1] Lean 4 lexer catches all 4 confirmed Lean 4.16.0 bypass constructs without false positives', () => {
  const bypasses: Array<[string, string]> = [
    ['whitespace between s! and "', 'def x : String := s! "hello {(sorry : Nat)}"'],
    ['block comment between s! and "', 'def x : String := s! /- c -/ "hello {(sorry : Nat)}"'],
    ['nested block comment between s! and "', 'def x : String := s! /- outer /- inner -/ -/ "hello {(admit : Nat)}"'],
    ['line comment between s! and "', 'def x : String := s! -- line comment\n"hello {(sorry : Nat)}"'],
    ['escaped single-quote char literal', `def p : Char × Char := ('\\'','"')\ntheorem t : False := by sorry\ndef q : String := "\\""`],
    ['astral Unicode surrogate-pair char literal', `def p : Char × Char := ('😀','"')\ntheorem t : False := by sorry\ndef q : String := "\\""`],
  ]

  for (const [label, src] of bypasses) {
    const violations = auditLeanSource('formal/lean/DentistryTables/Bypass.lean', src)
    assert.ok(
      violations.some((v) => v.includes('[lean-forbidden-token]')),
      `Expected Lean lexer to catch bypass (${label}), got: ${JSON.stringify(violations)}`
    )
  }

  // Clean Lean code using escaped quote and astral char literals must produce 0 violations
  const clean = `
def p1 : Char × Char := ('\\'','"')
def p2 : Char × Char := ('😀','"')
def s1 (n : Nat) : String := s! /- safe -/ "value = {n + 1}"
`
  assert.deepEqual(auditLeanSource('formal/lean/DentistryTables/Clean2.lean', clean), [])
})

// ============================================================================
// [M-2] TypeScript AST Ratchet 7 Confirmed Bypasses & New Security Surfaces
// ============================================================================

test('[M-2] TypeScript AST ratchets catch all 7 confirmed bypasses plus raw fetch and raw request.json/formData', () => {
  // 1. Named export declaration: export { handler as GET }
  assert.ok(
    auditTsSource(
      'app/api/admin/leak/route.ts',
      'const handler = async () => Response.json({}); export { handler as GET }'
    ).some((v) => v.includes('[admin-route-requires-auth-guard]'))
  )

  // 2. Discarded / unchecked guard calls
  assert.ok(
    auditTsSource(
      'app/api/admin/void-guard/route.ts',
      "export async function GET() { void requireAdminAction('read_dashboard'); return Response.json({}) }"
    ).some((v) => v.includes('[admin-route-requires-auth-guard]'))
  )
  assert.ok(
    auditTsSource(
      'app/api/admin/unchecked-guard/route.ts',
      "export async function GET() { const g = await requireAdminAction('read_dashboard'); return Response.json({ g }) }"
    ).some((v) => v.includes('[admin-route-requires-auth-guard]'))
  )

  // 3. Aliased globalThis.eval and .constructor.constructor gadget
  assert.ok(
    auditTsSource(
      'lib/bad-alias.ts',
      "export const run = (s: string) => { const ev = globalThis.eval; return ev(s) }"
    ).some((v) => v.includes('[no-eval-or-new-function]'))
  )
  assert.ok(
    auditTsSource(
      'lib/bad-ctor.ts',
      "export const run = () => ({}).constructor.constructor('return 1')()"
    ).some((v) => v.includes('[no-eval-or-new-function]'))
  )

  // 4. Dynamic import() and re-export in Layer-0 lib/state/**
  assert.ok(
    auditTsSource(
      'lib/state/dynamic-impure.ts',
      "export const load = () => import('@supabase/supabase-js')"
    ).some((v) => v.includes('[layer0-state-purity]'))
  )
  assert.ok(
    auditTsSource(
      'lib/state/reexport-impure.ts',
      "export { requireAdmin } from '@/lib/primitives/auth-guard'"
    ).some((v) => v.includes('[layer0-state-purity]'))
  )

  // 5. JSX spread and React.createElement dangerouslySetInnerHTML
  assert.ok(
    auditTsSource(
      'components/SpreadXss.tsx',
      'export function C({ x }: { x: string }) { const p = { dangerouslySetInnerHTML: { __html: x } }; return <div {...p} /> }'
    ).some((v) => v.includes('[no-unsanitized-dangerous-html]'))
  )
  assert.ok(
    auditTsSource(
      'components/CreateElXss.tsx',
      "export function C({ x }: { x: string }) { return React.createElement('div', { dangerouslySetInnerHTML: { __html: x } }) }"
    ).some((v) => v.includes('[no-unsanitized-dangerous-html]'))
  )

  // 6. Non-literal CORS wildcard via const alias
  assert.ok(
    auditTsSource(
      'app/api/cors-alias/route.ts',
      "const star = '*'; export const headers = { 'Access-Control-Allow-Origin': star }"
    ).some((v) => v.includes('[no-wildcard-cors]'))
  )

  // 7. Raw server-side fetch() and raw request.json() / request.formData()
  assert.ok(
    auditTsSource(
      'app/api/raw-fetch/route.ts',
      "export async function GET() { return fetch('https://example.com') }"
    ).some((v) => v.includes('[no-raw-server-fetch]'))
  )
  assert.ok(
    auditTsSource(
      'app/api/raw-body/route.ts',
      'export async function POST(request: NextRequest) { const b = await request.json(); return Response.json(b) }'
    ).some((v) => v.includes('[no-raw-request-body-parse]'))
  )
  assert.ok(
    auditTsSource(
      'app/api/raw-form/route.ts',
      'export async function POST(req: Request) { const f = await req.formData(); return Response.json(Boolean(f)) }'
    ).some((v) => v.includes('[no-raw-request-body-parse]'))
  )
})

// ============================================================================
// [M-3] Cross-Limiter Key Isolation & Trusted Proxy IP Header Extraction
// ============================================================================

test('[M-3] Rate limiters isolate keyspaces/windows per limiter and ignore spoofed proxy headers unless trusted', async () => {
  const limiterSearch = createRateLimiter({
    name: 'test-isolated-search',
    windowMs: 60_000,
    maxRequests: 10,
    trustProxyHeaders: true,
  })
  const limiterAuth = createRateLimiter({
    name: 'test-isolated-auth',
    windowMs: 15 * 60_000,
    maxRequests: 2,
    trustProxyHeaders: true,
  })

  const makeReq = (ip: string) =>
    new NextRequest('http://localhost/api/test', {
      headers: { 'cf-connecting-ip': ip },
    })

  const okNext = async () => NextResponse.json({ ok: true })

  // 6 hits on search limiter must NOT trigger 429 on auth limiter or shrink its 15m window
  for (let i = 0; i < 6; i++) {
    const res = await limiterSearch(makeReq('203.0.113.10'), okNext)
    assert.equal(res.status, 200)
  }

  const auth1 = await limiterAuth(makeReq('203.0.113.10'), okNext)
  assert.equal(auth1.status, 200)
  const auth2 = await limiterAuth(makeReq('203.0.113.10'), okNext)
  assert.equal(auth2.status, 200)
  const auth3 = await limiterAuth(makeReq('203.0.113.10'), okNext)
  assert.equal(auth3.status, 429)
  const retryAfterSec = Number(auth3.headers.get('Retry-After'))
  assert.ok(
    retryAfterSec > 600,
    `Auth limiter must retain its 15-minute window (>600s Retry-After), got ${retryAfterSec}s`
  )

  // Spoofed headers ignored when trustProxyHeaders is false
  const spoofReq = new NextRequest('http://localhost/api/test', {
    headers: {
      'cf-connecting-ip': '198.51.100.1',
      'x-real-ip': '198.51.100.2',
      'x-forwarded-for': '198.51.100.3, 198.51.100.4',
    },
  })
  assert.equal(extractClientKey(spoofReq, false), 'anonymous')
  assert.equal(extractClientKey(spoofReq, true), '198.51.100.1')

  // X-Forwarded-For takes rightmost trusted hop rather than attacker-prepended leftmost IP
  const xffReq = new NextRequest('http://localhost/api/test', {
    headers: { 'x-forwarded-for': '1.2.3.4, 203.0.113.55' },
  })
  assert.equal(extractClientKey(xffReq, true), '203.0.113.55')
})

// ============================================================================
// [M-4] readBoundedBytes Mid-Stream Abort & readBoundedFormData maxParts Cap
// ============================================================================

test('[M-4] readBoundedBytes rejects deterministically on mid-stream AbortSignal and readBoundedFormData enforces maxParts cap', async () => {
  const ac = new AbortController()
  let deliveredFirstChunk = false
  let notifyChunkRead: (() => void) | null = null
  const firstChunkRead = new Promise<void>((resolve) => {
    notifyChunkRead = resolve
  })

  const stalledStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!deliveredFirstChunk) {
        deliveredFirstChunk = true
        controller.enqueue(new TextEncoder().encode('{"partial":'))
        notifyChunkRead?.()
        return
      }
      // Second pull stalls forever unless reader.cancel() / abort fires
      return new Promise<void>(() => {})
    },
  })

  const req = new Request('http://localhost/api/upload', {
    method: 'POST',
    body: stalledStream,
    signal: ac.signal,
    // @ts-expect-error duplex required by Node undici Request for streaming body
    duplex: 'half',
  })

  const readPromise = readBoundedBytes(req, 1024 * 1024)
  await firstChunkRead
  ac.abort()

  await assert.rejects(
    () => readPromise,
    (err: unknown) => err instanceof ClientClosedRequestError
  )

  // readBoundedFormData enforces maxParts cap
  const boundary = '----TestBoundary12345'
  let multipartBody = ''
  for (let i = 0; i < 8; i++) {
    multipartBody += `--${boundary}\r\nContent-Disposition: form-data; name="field${i}"\r\n\r\nval${i}\r\n`
  }
  multipartBody += `--${boundary}--\r\n`

  const formReq = new Request('http://localhost/api/form', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: multipartBody,
  })
  await assert.rejects(
    () => readBoundedFormData(formReq, 1024 * 1024, 5),
    (err: unknown) => err instanceof PayloadTooLargeError
  )
})

// ============================================================================
// [M-5] CI elan SHA256 Pinning
// ============================================================================

test('[M-5] CI workflow pins elan version and SHA256 without curl | sh', () => {
  assert.deepEqual(auditCiElanPinning(), [])
})

// ============================================================================
// [M-6] Middleware Path-Injection Bypass Prevention
// ============================================================================

test('[M-6] Middleware rejects __clerk / clerk.accounts.dev substring path injection and protects /professional/*', () => {
  const middlewareSrc = fs.readFileSync(path.join(REPO_ROOT, 'middleware.ts'), 'utf8')
  const nonCommentSrc = middlewareSrc.replace(/\/\/.*$/gm, '')
  assert.ok(!nonCommentSrc.includes('.includes("__clerk")') && !nonCommentSrc.includes(".includes('__clerk')"))
  assert.ok(!nonCommentSrc.includes('clerk.accounts.dev'))
  assert.ok(!nonCommentSrc.includes('"/(.*)/(.*)$"') && !nonCommentSrc.includes("'/(.*)/(.*)$'"))
  assert.ok(nonCommentSrc.includes('"/professional/(.*)"'))
  assert.ok(nonCommentSrc.includes('isClerkInternalPath'))

  // Verify live production prefix-anchored isClerkInternalPath rejects substring bypasses
  assert.equal(isClerkInternalPath('/admin/articles/__clerk/edit'), false)
  assert.equal(isClerkInternalPath('/admin/comments/clerk.accounts.dev'), false)
  assert.equal(isClerkInternalPath('/professional/resources/__clerk'), false)
  assert.equal(isClerkInternalPath('/_next/static/chunk.js'), true)
  assert.equal(isClerkInternalPath('/api/clerk/webhook'), true)
  assert.equal(isClerkInternalPath('/__clerk'), true)
  assert.equal(isClerkInternalPath('/__clerk/v1'), true)
})

// ============================================================================
// [M-7] PostgREST Global Control Character Stripping
// ============================================================================

test('[M-7] escapePostgrestFilterValue and sanitizeContentDispositionFilename strip ALL control characters globally', () => {
  assert.equal(escapePostgrestFilterValue('\u0000\u0001hello\r\n\t\u001fworld\u007f\u0000'), 'helloworld')
  const safeName = sanitizeContentDispositionFilename('report\u0000\r\n\u0007"evil.pdf')
  assert.ok(!/[\u0000-\u001f\u007f"]/.test(safeName))
})

// ============================================================================
// [M-8] Polyglot Image/PDF Payload Rejection & Private Verification Storage
// ============================================================================

test('[M-8] Media validator blocks GIF/JPEG/PNG HTML+script polyglots and active PDF JS/OpenAction/hex-obfuscated tokens', () => {
  // GIF89a + <script>
  const gifPolyglot = Buffer.from('GIF89a\x01\x00\x01\x00<script>alert(1)</script>', 'latin1')
  assert.equal(
    validateMediaUpload({ bytes: gifPolyglot, declaredMime: 'image/gif', originalName: 'evil.gif' }).valid,
    false
  )

  // JPEG + <html><script>
  const jpgPolyglot = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('<html><script>alert(1)</script></html>', 'utf8'),
  ])
  assert.equal(
    validateMediaUpload({ bytes: jpgPolyglot, declaredMime: 'image/jpeg', originalName: 'evil.jpg' }).valid,
    false
  )

  // PNG + <svg onload=...>
  const pngPolyglot = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('<svg onload=alert(1)>', 'utf8'),
  ])
  assert.equal(
    validateMediaUpload({ bytes: pngPolyglot, declaredMime: 'image/png', originalName: 'evil.png' }).valid,
    false
  )

  // Active PDF with /JavaScript & /OpenAction
  const pdfJs = Buffer.from('%PDF-1.7\n1 0 obj << /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >>\nendobj', 'latin1')
  assert.equal(
    validateMediaUpload({ bytes: pdfJs, declaredMime: 'application/pdf', originalName: 'evil.pdf' }).valid,
    false
  )

  // Active PDF with hex-obfuscated /J#53 (/JS)
  const pdfHexJs = Buffer.from('%PDF-1.7\n1 0 obj << /J#53 (app.alert(1)) >>\nendobj', 'latin1')
  assert.equal(
    validateMediaUpload({ bytes: pdfHexJs, declaredMime: 'application/pdf', originalName: 'evil-hex.pdf' }).valid,
    false
  )

  // Clean benign raster & PDF still pass
  const cleanPdf = Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >>\nendobj', 'latin1')
  assert.equal(
    validateMediaUpload({ bytes: cleanPdf, declaredMime: 'application/pdf', originalName: 'clean.pdf' }).valid,
    true
  )

  // Verification upload route must NOT generate/store public URLs
  const verifUploadSrc = fs.readFileSync(
    path.join(REPO_ROOT, 'app/api/professional/verification/upload/route.ts'),
    'utf8'
  )
  assert.ok(!verifUploadSrc.includes('getPublicUrl'))
})

// ============================================================================
// [L-1] PDF Resource ID Allowlist & Prototype Pollution Rejection
// ============================================================================

test('[L-1] Consent form and education material PDF generators reject prototype keys and unknown IDs', async () => {
  const badIds = ['toString', 'constructor', '__proto__', 'hasOwnProperty', '../../etc/passwd', 'unknown-id']
  const practice = {
    practiceName: 'Test Dental',
    practiceAddress: '1 High St',
    professionalName: 'Dr. Test',
    gdcNumber: '123456',
  }

  for (const id of badIds) {
    assert.equal(isValidConsentFormId(id), false)
    assert.equal(isValidEducationMaterialId(id), false)
    await assert.rejects(() => generateConsentFormPDF(id, practice))
    await assert.rejects(() => generateEducationMaterialPDF(id, practice))
  }

  assert.equal(isValidConsentFormId('dental-implants'), true)
  assert.equal(isValidEducationMaterialId('denture-care'), true)
  const consentPdf = await generateConsentFormPDF('dental-implants', practice)
  assert.ok(consentPdf.byteLength > 100)
  const eduPdf = await generateEducationMaterialPDF('denture-care', practice)
  assert.ok(eduPdf.byteLength > 100)
})

// ============================================================================
// [L-2] AxiomAudit.lean Dynamic Discovery & Strict LCNF Check
// ============================================================================

test('[L-2] AxiomAudit.lean dynamically discovers package modules and restricts LCNF IR checks', () => {
  assert.deepEqual(auditLeanAxiomAuditIntegrity(), [])
})

// ============================================================================
// [L-3] Resource Cleanup & Sanitized Glossary Error Responses
// ============================================================================

test('[L-3] PerformanceMetricsCollector supports idempotent destroy() cleanup and glossary routes sanitize errors', () => {
  assert.doesNotThrow(() => {
    performanceMetrics.destroy()
    performanceMetrics.destroy()
  })

  for (const route of [
    'app/api/glossary/generate/route.ts',
    'app/api/admin/glossary/enhance-metadata/route.ts',
    'app/api/admin/glossary/update-metadata/route.ts',
  ]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, route), 'utf8')
    assert.ok(src.includes('handleBoundaryError'), `${route} must sanitize errors via handleBoundaryError`)
  }
})
