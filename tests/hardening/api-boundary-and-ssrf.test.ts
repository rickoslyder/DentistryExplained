import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  ClientClosedRequestError,
  InvalidJsonBodyError,
  PayloadTooLargeError,
  buildCorsHeaders,
  handleBoundaryError,
  readBoundedBytes,
  readBoundedFormData,
  readBoundedJson,
  resolveAllowedOrigin,
  safeJsonParse,
} from '@/lib/primitives/api-boundary'
import {
  SsrfBlockedError,
  assertSafeDnsResolution,
  createPinnedLookup,
  isPrivateOrReservedIp,
  parseAndValidateOutboundUrl,
  pinnedNodeFetch,
  safeFetch,
} from '@/lib/primitives/http-safe'

function makeChunkedRequest(chunks: Uint8Array[], signal?: AbortSignal): Request {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk)
      }
      controller.close()
    },
  })
  return new Request('https://dentistry-explained.vercel.app/api/test', {
    method: 'POST',
    body: stream,
    // @ts-expect-error Node fetch requires duplex for ReadableStream bodies
    duplex: 'half',
    signal,
  })
}

test('Streaming bounded body reader enforces cap without Content-Length and cancels oversized stream', async () => {
  const chunkA = new TextEncoder().encode('{"hello":')
  const chunkB = new TextEncoder().encode('"world"}')
  const okReq = makeChunkedRequest([chunkA, chunkB])
  const parsed = await readBoundedJson<{ hello: string }>(okReq, 64)
  assert.deepEqual(parsed, { hello: 'world' })

  // Oversized chunked stream (no Content-Length header) must throw PayloadTooLargeError (413)
  let cancelled = false
  const oversizedStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(64))
    },
    cancel() {
      cancelled = true
    },
  })
  const bigReq = new Request('https://dentistry-explained.vercel.app/api/test', {
    method: 'POST',
    body: oversizedStream,
    // @ts-expect-error Node fetch requires duplex
    duplex: 'half',
  })

  await assert.rejects(() => readBoundedBytes(bigReq, 100), PayloadTooLargeError)
  assert.equal(cancelled, true, 'oversized stream reader must be cancelled immediately')
})

test('Aborted request maps to ClientClosedRequestError and HTTP 499', async () => {
  const ac = new AbortController()
  ac.abort()
  const req = makeChunkedRequest([new Uint8Array([1, 2, 3])], ac.signal)
  await assert.rejects(() => readBoundedBytes(req, 1024), ClientClosedRequestError)

  const res = handleBoundaryError(new ClientClosedRequestError(), 'test')
  assert.equal(res.status, 499)

  const nativeAbort = Object.assign(new Error('Aborted'), { name: 'AbortError' })
  assert.equal(handleBoundaryError(nativeAbort, 'test').status, 499)
})

test('Prototype-safe JSON parser strips __proto__, constructor, prototype keys', () => {
  const malicious = '{"name":"ok","__proto__":{"isAdmin":true},"nested":{"constructor":{"x":1},"prototype":{"y":2},"good":3}}'
  const result = safeJsonParse<Record<string, unknown>>(malicious)
  assert.equal(result.name, 'ok')
  assert.equal(Object.prototype.hasOwnProperty.call(result, '__proto__'), false)
  assert.equal(({} as Record<string, unknown>).isAdmin, undefined)
  const nested = result.nested as Record<string, unknown>
  assert.equal(Object.prototype.hasOwnProperty.call(nested, 'constructor'), false)
  assert.equal(Object.prototype.hasOwnProperty.call(nested, 'prototype'), false)
  assert.equal(nested.good, 3)

  assert.throws(() => safeJsonParse('{bad json'), InvalidJsonBodyError)
})

test('CORS builder never emits wildcard origin with credentials and rejects untrusted origins', () => {
  assert.equal(resolveAllowedOrigin('*', ['https://dentistry-explained.vercel.app']), null)
  assert.equal(resolveAllowedOrigin('https://evil.example', ['https://dentistry-explained.vercel.app']), null)
  assert.equal(
    resolveAllowedOrigin('https://dentistry-explained.vercel.app', ['https://dentistry-explained.vercel.app']),
    'https://dentistry-explained.vercel.app'
  )

  const evilReq = new Request('https://dentistry-explained.vercel.app/api/admin/settings', {
    headers: { origin: 'https://evil.example' },
  })
  const evilHeaders = buildCorsHeaders(evilReq, ['GET'], ['https://dentistry-explained.vercel.app'])
  assert.equal(evilHeaders['Access-Control-Allow-Origin'], undefined)
  assert.equal(evilHeaders['Access-Control-Allow-Credentials'], undefined)

  const okReq = new Request('https://dentistry-explained.vercel.app/api/admin/settings', {
    headers: { origin: 'https://dentistry-explained.vercel.app' },
  })
  const okHeaders = buildCorsHeaders(okReq, ['GET'], ['https://dentistry-explained.vercel.app'])
  assert.equal(okHeaders['Access-Control-Allow-Origin'], 'https://dentistry-explained.vercel.app')
  assert.equal(okHeaders['Access-Control-Allow-Credentials'], 'true')
})

test('SSRF IP classifier blocks all private, loopback, metadata, CGNAT, ULA, and IPv4-mapped IPv6 ranges', () => {
  const blocked = [
    '0.0.0.0',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:169.254.169.254',
    '::ffff:7f00:1',
    '::ffff:a9fe:a9fe',
    '2130706433',
    '0x7f000001',
    '0177.0.0.1',
  ]
  for (const ip of blocked) {
    assert.equal(isPrivateOrReservedIp(ip), true, `must block ${ip}`)
  }

  const allowed = ['8.8.8.8', '1.1.1.1', '93.184.216.34', '172.32.0.1', '2606:4700:4700::1111']
  for (const ip of allowed) {
    assert.equal(isPrivateOrReservedIp(ip), false, `must allow public IP ${ip}`)
  }
})

test('SSRF safeFetch blocks DNS rebinding and malicious redirects to internal hosts', async () => {
  assert.throws(() => parseAndValidateOutboundUrl('http://169.254.169.254/latest/meta-data/'), SsrfBlockedError)
  assert.throws(() => parseAndValidateOutboundUrl('https://metadata.google.internal/computeMetadata/v1/'), SsrfBlockedError)
  assert.throws(() => parseAndValidateOutboundUrl('https://user:pass@example.com/'), SsrfBlockedError)
  assert.throws(() => parseAndValidateOutboundUrl('file:///etc/passwd'), SsrfBlockedError)

  // DNS resolving to private IP must be rejected before fetch is ever called
  await assert.rejects(
    () =>
      assertSafeDnsResolution('rebind.attacker.example', async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ]),
    SsrfBlockedError
  )

  // Redirect from public host to 169.254.169.254 MUST be blocked on hop re-validation
  let fetchCalls = 0
  await assert.rejects(
    () =>
      safeFetch('https://public.example/start', {
        dnsResolver: async (host) => {
          if (host === 'public.example') return [{ address: '93.184.216.34', family: 4 }]
          return [{ address: '169.254.169.254', family: 4 }]
        },
        fetchImpl: async () => {
          fetchCalls++
          return new Response(null, {
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data/' },
          })
        },
      }),
    SsrfBlockedError
  )
  assert.equal(fetchCalls, 1, 'second hop to metadata IP must never execute')
})

test('Streaming bounded FormData reader parses valid multipart and rejects chunked oversized multipart', async () => {
  const boundary = '----DentistryBoundary123'
  const validMultipart = [
    `--${boundary}\r\n`,
    'Content-Disposition: form-data; name="title"\r\n\r\n',
    'Enamel Guide\r\n',
    `--${boundary}--\r\n`,
  ].join('')

  const validStream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoded = new TextEncoder().encode(validMultipart)
      controller.enqueue(encoded.subarray(0, 24))
      controller.enqueue(encoded.subarray(24))
      controller.close()
    },
  })
  const okReq = new Request('https://dentistry-explained.vercel.app/api/admin/media/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: validStream,
    // @ts-expect-error Node fetch requires duplex
    duplex: 'half',
  })

  const form = await readBoundedFormData(okReq, 4096)
  assert.equal(form.get('title'), 'Enamel Guide')

  // Oversized chunked multipart without Content-Length MUST throw PayloadTooLargeError
  const bigStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(128))
    },
  })
  const bigReq = new Request('https://dentistry-explained.vercel.app/api/admin/media/upload', {
    method: 'POST',
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    body: bigStream,
    // @ts-expect-error Node fetch requires duplex
    duplex: 'half',
  })

  await assert.rejects(() => readBoundedFormData(bigReq, 100), PayloadTooLargeError)
})

test('SSRF IP-pinning: createPinnedLookup and pinnedNodeFetch bind directly to validated IP with original Host header', async () => {
  const lookup = createPinnedLookup('public.example', [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ])

  await new Promise<void>((resolve, reject) => {
    lookup('public.example', { family: 4 }, (err, addr, fam) => {
      if (err) return reject(err)
      assert.equal(addr, '93.184.216.34')
      assert.equal(fam, 4)
      resolve()
    })
  })

  await new Promise<void>((resolve, reject) => {
    lookup('public.example', { all: true }, (err, addrs) => {
      if (err) return reject(err)
      assert.ok(Array.isArray(addrs))
      assert.equal(addrs.length, 2)
      assert.equal(addrs[0].address, '93.184.216.34')
      resolve()
    })
  })

  await new Promise<void>((resolve) => {
    lookup('attacker.example', { family: 4 }, (err) => {
      assert.ok(err instanceof SsrfBlockedError)
      resolve()
    })
  })

  // Live in-process loopback server verifies pinnedNodeFetch connects via pinned lookup
  // while preserving original Host header and returning 302 untouched (redirect: manual).
  let seenHost: string | undefined
  const server = http.createServer((req, res) => {
    seenHost = req.headers.host
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' })
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, host: req.headers.host }))
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const addr = server.address()
    assert.ok(addr && typeof addr === 'object')
    const url = new URL(`http://pinned-host.example:${addr.port}/check`)
    const res = await pinnedNodeFetch(
      url,
      [{ address: '127.0.0.1', family: 4 }],
      { method: 'GET' },
      AbortSignal.timeout(5000)
    )
    assert.equal(res.status, 200)
    const json = await res.json() as { ok: boolean; host: string }
    assert.equal(json.ok, true)
    assert.equal(seenHost, `pinned-host.example:${addr.port}`)

    const redirRes = await pinnedNodeFetch(
      new URL(`http://pinned-host.example:${addr.port}/redirect`),
      [{ address: '127.0.0.1', family: 4 }],
      { method: 'GET' },
      AbortSignal.timeout(5000)
    )
    assert.equal(redirRes.status, 302, 'pinnedNodeFetch must never auto-follow redirects')
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  // DNS rebinding TOCTOU: dnsResolver is queried exactly once per hop
  let dnsQueries = 0
  const resp = await safeFetch('https://rebind-once.example/data', {
    dnsResolver: async () => {
      dnsQueries += 1
      if (dnsQueries === 1) return [{ address: '93.184.216.34', family: 4 }]
      return [{ address: '127.0.0.1', family: 4 }]
    },
    fetchImpl: async () => new Response('ok', { status: 200 }),
  })
  assert.equal(resp.status, 200)
  assert.equal(dnsQueries, 1, 'safeFetch must resolve DNS once per hop')
})
