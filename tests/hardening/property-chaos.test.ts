import test from 'node:test'
import assert from 'node:assert/strict'

import {
  CANONICAL_ROLES,
  ADMIN_ACTIONS,
  ROLE_RANK,
  SELF_UPDATABLE_METADATA_FIELDS,
  PRIVILEGED_METADATA_FIELDS,
  normalizeRole,
  canRolePerform,
  canGrantRole,
  canUserSelfUpdateField,
  isPrivilegedMetadataField,
  ARTICLE_STATUSES,
  canTransitionArticleStatus,
  canApplyAutosave,
  canTransitionVerification,
  canRoleReviewVerification,
  canTransitionModeration,
  canRoleModerateComment,
  type CanonicalRole,
  type ArticleStatus,
  type VerificationStatus,
  type ModerationStatus,
} from '@/lib/state'
import {
  sanitizeHtmlSafe,
  validateSafeLinkUrl,
  validateSafeEmbedUrl,
  validateSafeFileName,
  sanitizeContentDispositionFilename,
  validateMediaUpload,
  buildSafePostgrestIlikeOr,
  neutralizeCsvCell,
} from '@/lib/primitives/sanitize'
import {
  readBoundedBytes,
  readBoundedJson,
  PayloadTooLargeError,
  ClientClosedRequestError,
  handleBoundaryError,
} from '@/lib/primitives/api-boundary'
import { renderEmailTemplate } from '@/lib/email/template-renderer'

/**
 * Deterministic Mulberry32 PRNG for reproducible property & chaos testing.
 * Zero real sleep() calls anywhere in this suite.
 */
function createPrng(seed: number) {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, maxInclusive: number) =>
    min + Math.floor(next() * (maxInclusive - min + 1))
  const pick = <T>(arr: readonly T[]): T => arr[int(0, arr.length - 1)]!
  return { next, int, pick }
}

test('property: exhaustive RBAC non-escalation & adversarial role normalization', () => {
  const rng = createPrng(0xdec0de01)

  // Exhaustive matrix over all canonical roles x actions
  for (const role of CANONICAL_ROLES) {
    if (role === 'patient' || role === 'professional') {
      for (const action of ADMIN_ACTIONS) {
        assert.equal(
          canRolePerform(role, action),
          false,
          `Non-staff role "${role}" must NEVER perform admin action "${action}"`
        )
      }
    }
    for (const target of CANONICAL_ROLES) {
      if (canGrantRole(role, target, false)) {
        assert.equal(role, 'admin', 'Only admin can grant roles')
        assert.ok(ROLE_RANK[role] >= ROLE_RANK[target])
      }
      if (role === 'admin' && target !== 'admin') {
        assert.equal(canGrantRole(role, target, true), false, 'Admin cannot self-demote')
      }
    }
  }

  // Disjointness of self-updatable vs privileged metadata fields
  for (const field of SELF_UPDATABLE_METADATA_FIELDS) {
    assert.equal(isPrivilegedMetadataField(field), false)
  }
  for (const field of PRIVILEGED_METADATA_FIELDS) {
    assert.equal(canUserSelfUpdateField(field), false)
  }

  // 250 adversarial role strings (prototype keys, whitespace, casing, control chars)
  const evilTokens = [
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'superadmin',
    'root',
    'ADMIN\x00',
    'admin;drop',
    'moderator\nadmin',
    'editor ',
    '',
    '   ',
    'null',
    'undefined',
  ]
  for (let i = 0; i < 250; i++) {
    const raw =
      i < evilTokens.length
        ? evilTokens[i]!
        : `${rng.pick(['admin', 'mod', 'root', 'x', '__proto__'])}${rng.pick(['!', '\x00', ' ', '/', '\\', '\t', '1'])}`
    const normalized = normalizeRole(raw)
    assert.ok(
      (CANONICAL_ROLES as readonly string[]).includes(normalized),
      `Normalized role "${normalized}" must be a canonical role`
    )
    if (raw.trim().toLowerCase() !== 'admin' && raw.trim().toLowerCase() !== 'editor' && raw.trim().toLowerCase() !== 'moderator') {
      assert.equal(
        canRolePerform(normalized, 'grant_admin_access'),
        false,
        `Adversarial role "${JSON.stringify(raw)}" must never normalize to grant_admin_access`
      )
    }
  }
})

test('property: seeded filename traversal & disguised SVG/HTML polyglot upload fuzzing', () => {
  const rng = createPrng(0x5afe0002)
  const traversalFragments = [
    '../',
    '..\\',
    '%2e%2e/',
    '..%2f',
    '/',
    '\\',
    '\x00',
    '\r\n',
    '....//',
    '.env',
    '.htaccess',
    'CON',
    'a/b/c.png',
  ]

  for (let i = 0; i < 250; i++) {
    const base = rng.pick(traversalFragments)
    const suffix = rng.pick(['secret.txt', 'shell.svg', 'passwd', 'photo.png', ''])
    const candidate = `${base}${suffix}`
    const res = validateSafeFileName(candidate)
    if (candidate.includes('..') || candidate.includes('/') || candidate.includes('\\') || candidate.includes('\x00') || candidate.startsWith('.') || candidate.includes('%')) {
      assert.equal(res.valid, false, `Must reject unsafe filename: ${JSON.stringify(candidate)}`)
    }
    const disp = sanitizeContentDispositionFilename(candidate)
    assert.ok(!disp.includes('\r') && !disp.includes('\n') && !disp.includes('"') && !disp.includes('/') && !disp.includes('\\'))
  }

  // Polyglot & disguised dangerous uploads (SVG, HTML, XML, random garbage pretending to be PNG/JPEG/PDF)
  const dangerousPayloads = [
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    '<?xml version="1.0"?><svg><script>alert(1)</script></svg>',
    '<!DOCTYPE html><html><script>alert(1)</script></html>',
    '   \n\t<html onclick="x">',
    '<script>fetch("https://evil.example")</script>',
    'MZ\x90\x00\x03\x00\x00\x00',
    '#!/bin/sh\nrm -rf /',
  ]
  const spoofedClaims = [
    { originalName: 'logo.png', declaredMime: 'image/png' },
    { originalName: 'xray.jpg', declaredMime: 'image/jpeg' },
    { originalName: 'gdc.pdf', declaredMime: 'application/pdf' },
    { originalName: 'icon.svg', declaredMime: 'image/svg+xml' },
    { originalName: 'avatar.webp', declaredMime: 'image/webp' },
  ]

  for (const payload of dangerousPayloads) {
    const bytes = new TextEncoder().encode(payload)
    for (const claim of spoofedClaims) {
      const verdict = validateMediaUpload({
        originalName: claim.originalName,
        declaredMime: claim.declaredMime,
        bytes,
        verificationOnly: rng.pick([true, false]),
      })
      assert.equal(
        verdict.valid,
        false,
        `Disguised payload (${payload.slice(0, 20)}) claimed as ${claim.declaredMime} must be rejected`
      )
    }
  }
})

test('property: seeded PostgREST filter injection & CSV formula neutralization', () => {
  const rng = createPrng(0x90570003)
  const columns = ['title', 'slug', 'excerpt']
  const injectParts = [
    ',role.eq.admin',
    '),id.gt.0',
    'a,b.ilike.*x*',
    'test" OR 1=1--',
    'foo(bar)baz',
    '100%_wild*card',
    'line1\nline2\r\n',
    'a\\b\\c',
  ]

  for (let i = 0; i < 200; i++) {
    const raw = `${rng.pick(injectParts)}${rng.pick(injectParts)}`
    const clause = buildSafePostgrestIlikeOr(columns, raw)
    if (clause !== null) {
      // Exact clause count MUST equal columns.length (never injected extra OR predicates)
      const parts = clause.split(',')
      assert.equal(parts.length, columns.length, `Filter injection expanded OR clause: ${clause}`)
      for (let c = 0; c < columns.length; c++) {
        assert.ok(
          parts[c]!.startsWith(`${columns[c]}.ilike.%`) && parts[c]!.endsWith('%'),
          `Unexpected clause shape: ${parts[c]}`
        )
        assert.ok(!parts[c]!.includes('(') && !parts[c]!.includes(')'), `Unescaped parens in ${parts[c]}`)
      }
    }
  }

  // CSV formula neutralization
  const formulaPrefixes = ['=', '+', '-', '@', '\t=', '\r+cmd', '  =HYPERLINK("http://evil")']
  for (const raw of formulaPrefixes) {
    const cell = neutralizeCsvCell(raw)
    assert.ok(cell.startsWith("'"), `Formula cell ${JSON.stringify(raw)} must be prefixed with apostrophe, got ${cell}`)
  }
})

test('property: seeded HTML/URL/Email XSS sanitization fuzzing', () => {
  const rng = createPrng(0x75500004)
  const xssVectors = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload="alert(1)"><desc></desc></svg>',
    '<a href="javascript:alert(1)">click</a>',
    '<a href="  JaVaScRiPt:alert(1)">click</a>',
    '<a href="data:text/html,<script>alert(1)</script>">click</a>',
    '<iframe src="https://evil.example/phish"></iframe>',
    '<div style="background:url(javascript:alert(1))" onclick="steal()">hi</div>',
    '<math><mtext><img src=x onerror=alert(1)></mtext></math>',
    '<form action="https://evil.example"><button>go</button></form>',
  ]

  for (let i = 0; i < 150; i++) {
    const v1 = rng.pick(xssVectors)
    const v2 = rng.pick(xssVectors)
    const profile = rng.pick(['article', 'user', 'email', 'strict'] as const)
    const cleaned = sanitizeHtmlSafe(`<p>Dental care</p>${v1}<span>${v2}</span>`, profile)
    assert.ok(!/<script\b/i.test(cleaned), `Script tag survived (${profile}): ${cleaned}`)
    assert.ok(!/\bon(?:error|load|click|mouseover)\s*=/i.test(cleaned), `Event handler survived (${profile}): ${cleaned}`)
    assert.ok(!/javascript:/i.test(cleaned), `javascript: URI survived (${profile}): ${cleaned}`)
    assert.ok(!/<iframe\b/i.test(cleaned), `iframe survived (${profile}): ${cleaned}`)
    assert.ok(!/<svg\b/i.test(cleaned), `svg survived (${profile}): ${cleaned}`)
  }

  // Link & embed URL scheme fuzzing
  const evilUrls = [
    'javascript:alert(1)',
    '  JAVASCRIPT:void(0)',
    'vbscript:msgbox(1)',
    'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    'blob:https://dentistryexplained.com/abc',
    '//evil.example/phish',
    'https://evil.example/embed/123',
  ]
  for (const url of evilUrls) {
    if (!url.startsWith('https://')) {
      assert.equal(validateSafeLinkUrl(url), null, `Unsafe link must be rejected: ${url}`)
    }
    assert.equal(validateSafeEmbedUrl(url), null, `Untrusted embed host/scheme must be rejected: ${url}`)
  }

  // Email template renderer prototype lookup & variable HTML escaping
  const rendered = renderEmailTemplate(
    {
      subject: 'Welcome {{name}}\r\nBcc: attacker@evil.example',
      body_html:
        '<p>Hello {{name}}! Prototype: {{__proto__}} {{constructor}} {{toString}}</p><script>bad()</script>',
    },
    { name: '<img src=x onerror=alert(1)>' }
  )
  assert.ok(!rendered.subject.includes('\r') && !rendered.subject.includes('\n'))
  assert.ok(!rendered.body_html.includes('<script>'))
  assert.ok(!rendered.body_html.includes('<img'))
  assert.ok(rendered.body_html.includes('&lt;img'))
  assert.ok(!rendered.body_html.includes('function Object'))
})

test('chaos: seeded streaming chunked body caps, mid-stream abort -> 499, prototype stripping', async () => {
  const rng = createPrng(0x57ea0005)

  for (let trial = 0; trial < 80; trial++) {
    const maxBytes = rng.int(16, 256)
    const exceed = trial % 2 === 0
    const totalBytes = exceed ? maxBytes + rng.int(1, 64) : rng.int(1, maxBytes)
    const payload = new Uint8Array(totalBytes).fill(65) // 'A'

    // Split payload into random chunks
    const chunks: Uint8Array[] = []
    let offset = 0
    while (offset < payload.length) {
      const len = Math.min(payload.length - offset, rng.int(1, 23))
      chunks.push(payload.subarray(offset, offset + len))
      offset += len
    }

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk)
        }
        controller.close()
      },
    })
    const req = new Request('https://dentistryexplained.com/api/test', {
      method: 'POST',
      body: stream,
      duplex: 'half',
    } as RequestInit)

    if (exceed) {
      await assert.rejects(
        () => readBoundedBytes(req, maxBytes),
        (err: unknown) => err instanceof PayloadTooLargeError
      )
    } else {
      const out = await readBoundedBytes(req, maxBytes)
      assert.equal(out.byteLength, totalBytes)
    }
  }

  // Mid-stream abort maps cleanly to ClientClosedRequestError -> HTTP 499
  const abortErr = new DOMException('Client disconnected', 'AbortError')
  const abortingStream = new ReadableStream<Uint8Array>({
    pull() {
      return Promise.reject(abortErr)
    },
  })
  const abortedReq = new Request('https://dentistryexplained.com/api/test', {
    method: 'POST',
    body: abortingStream,
    duplex: 'half',
  } as RequestInit)

  let caught: unknown = null
  try {
    await readBoundedBytes(abortedReq, 1024)
  } catch (e) {
    caught = e
  }
  assert.ok(caught instanceof ClientClosedRequestError)
  const resp = handleBoundaryError(caught, 'chaos-stream-abort')
  assert.equal(resp.status, 499)

  // Prototype pollution stripping via readBoundedJson
  const pollutedReq = new Request('https://dentistryexplained.com/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{"title":"Safe","__proto__":{"isAdmin":true},"constructor":{"prototype":{"pwn":1}}}',
  })
  const parsed = await readBoundedJson<Record<string, unknown>>(pollutedReq, 1024)
  assert.equal(parsed.title, 'Safe')
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, '__proto__'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'constructor'), false)
  assert.equal(({} as Record<string, unknown>).isAdmin, undefined)
})

test('chaos: deterministic concurrent interleaving simulation for article autosave/publish & verification/moderation CAS', () => {
  const rng = createPrng(0xc00c0006)

  // 1. Article Autosave & Publish interleaving (150 seeds x 50 steps = 7,500 steps)
  for (let seed = 0; seed < 150; seed++) {
    let status: ArticleStatus = 'draft'
    let version = 0
    let publishedVersion = 0
    let liveContentVer = 0
    let draftBufferVer = 0
    let archivedDraftVer = 0
    const inFlight: Array<{ baseVer: number; aborted: boolean } | null> = [null, null]

    for (let step = 0; step < 50; step++) {
      const op = rng.int(0, 7)
      const editorIdx = rng.int(0, 1)

      if (op === 0 && !inFlight[editorIdx]) {
        inFlight[editorIdx] = { baseVer: version, aborted: false }
      } else if (op === 1 && inFlight[editorIdx] && !inFlight[editorIdx]!.aborted) {
        inFlight[editorIdx]!.aborted = true
      } else if (op === 2 && inFlight[editorIdx]?.aborted) {
        inFlight[editorIdx] = null
      } else if (op === 3 && inFlight[editorIdx] && !inFlight[editorIdx]!.aborted) {
        const req = inFlight[editorIdx]!
        const decision = canApplyAutosave(status, version, req.baseVer)
        if (decision.allowed) {
          assert.equal(req.baseVer, version, 'Live autosave guard must enforce version fence')
          assert.notEqual(status, 'archived', 'Live autosave guard must reject archived articles')
          const nextVer = version + 1
          version = nextVer
          draftBufferVer = nextVer
          if (status !== 'published') {
            liveContentVer = nextVer
          }
        }
        inFlight[editorIdx] = null
      } else if (op >= 4) {
        const target = rng.pick(ARTICLE_STATUSES)
        if (canTransitionArticleStatus(status, target) && target !== status) {
          assert.ok(
            !(status === 'published' && target === 'draft'),
            'Published article must never transition directly to draft'
          )
          status = target
          if (target === 'published') {
            version += 1
            publishedVersion = version
            liveContentVer = version
            draftBufferVer = version
          } else if (target === 'archived') {
            archivedDraftVer = draftBufferVer
          }
        }
      }

      // Safety invariants asserted at every single step
      assert.ok(liveContentVer >= publishedVersion, 'NoStaleContentRegression')
      assert.ok(publishedVersion <= version && liveContentVer <= version, 'MonotonicVersions')
      if (status === 'archived') {
        assert.ok(draftBufferVer <= archivedDraftVer, 'ArchivedNeverMutatedByAutosave')
      }
    }
  }

  // 2. Verification & Moderation concurrent reviewer interleaving with mid-flight revocations (150 seeds x 50 steps)
  for (let seed = 0; seed < 150; seed++) {
    const roles: CanonicalRole[] = ['admin', 'admin']
    let verifStatus: VerificationStatus = 'pending'
    let verifCycleDecisions = 0
    let modStatus: ModerationStatus = 'pending'
    let modQueueResolved = false
    let modQueueResolutionCount = 0
    const inFlightVerif: boolean[] = [false, false]
    const inFlightMod: boolean[] = [false, false]

    for (let step = 0; step < 50; step++) {
      const r = rng.int(0, 1)
      const op = rng.int(0, 9)

      if (op === 0 && roles[r] === 'admin') {
        roles[r] = 'moderator'
      } else if (op === 1 && (roles[r] === 'admin' || roles[r] === 'moderator')) {
        roles[r] = 'patient'
      } else if (op === 2 && !inFlightVerif[r] && verifStatus === 'pending' && roles[r] === 'admin') {
        inFlightVerif[r] = true
      } else if (op === 3 && inFlightVerif[r]) {
        const decision: VerificationStatus = rng.pick(['approved', 'rejected'])
        // Server re-checks live role AND CAS status via live state machine
        if (canRoleReviewVerification(roles[r]!, verifStatus, decision)) {
          assert.equal(roles[r], 'admin', 'Only live admin can commit verification review')
          assert.equal(verifStatus, 'pending', 'CAS must require pending verification status')
          verifStatus = decision
          verifCycleDecisions += 1
        }
        inFlightVerif[r] = false
      } else if (op === 4 && verifStatus === 'approved' && canTransitionVerification(verifStatus, 'revoked')) {
        verifStatus = 'revoked'
      } else if (op === 5 && (verifStatus === 'rejected' || verifStatus === 'revoked') && canTransitionVerification(verifStatus, 'pending')) {
        verifStatus = 'pending'
        verifCycleDecisions = 0
      } else if (op === 6 && modStatus === 'pending' && (roles[r] === 'admin' || roles[r] === 'moderator')) {
        if (canTransitionModeration(modStatus, 'flagged')) {
          modStatus = 'flagged'
        }
      } else if (op === 7 && !inFlightMod[r] && !modQueueResolved && (roles[r] === 'admin' || roles[r] === 'moderator')) {
        inFlightMod[r] = true
      } else if (op === 8 && inFlightMod[r]) {
        const decision: ModerationStatus = rng.pick(['approved', 'rejected'])
        // Queue CAS: item must still be unresolved (pending/flagged), plus live RBAC + transition check
        const queueCasMatches = !modQueueResolved && (modStatus === 'pending' || modStatus === 'flagged')
        if (queueCasMatches && canRoleModerateComment(roles[r]!, modStatus, decision)) {
          assert.ok(roles[r] === 'admin' || roles[r] === 'moderator', 'Only live staff can moderate')
          modStatus = decision
          modQueueResolved = true
          modQueueResolutionCount += 1
        }
        inFlightMod[r] = false
      } else if (op === 9 && modStatus === 'rejected') {
        // Terminal rejected comment must never escape rejected state regardless of actor
        assert.equal(canRoleModerateComment('admin', modStatus, 'approved'), false)
        assert.equal(canRoleModerateComment('admin', modStatus, 'pending'), false)
        assert.equal(canRoleModerateComment('admin', modStatus, 'flagged'), false)
      }

      // Safety invariants asserted at every single step
      assert.ok(verifCycleDecisions <= 1, 'SingleDecisionPerVerificationCycle')
      assert.ok(modQueueResolutionCount <= 1, 'SingleDecisionPerModerationItem')
    }
  }
})
