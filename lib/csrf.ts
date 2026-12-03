import { SignJWT, jwtVerify } from 'jose'
import { cookies } from 'next/headers'
import { NextRequest } from 'next/server'
import { randomBytes, timingSafeEqual } from 'node:crypto'

const CSRF_COOKIE_NAME = 'csrf-token'
const CSRF_HEADER_NAME = 'x-csrf-token'
const TOKEN_EXPIRY = 24 * 60 * 60 * 1000 // 24 hours

let ephemeralDevSecret: Uint8Array | null = null

function getCsrfSecret(): Uint8Array {
  const configured = process.env.CSRF_SECRET
  if (configured && configured.length >= 16) {
    return new TextEncoder().encode(configured)
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('CSRF_SECRET environment variable must be configured in production')
  }
  if (!ephemeralDevSecret) {
    ephemeralDevSecret = randomBytes(32)
  }
  return ephemeralDevSecret
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export async function generateCSRFToken(): Promise<string> {
  const token = await new SignJWT({
    purpose: 'csrf',
    nonce: randomBytes(16).toString('hex'),
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setExpirationTime('24h')
    .setIssuedAt()
    .sign(getCsrfSecret())

  return token
}

export async function verifyCSRFToken(token: string): Promise<boolean> {
  try {
    const { payload } = await jwtVerify(token, getCsrfSecret(), {
      algorithms: ['HS256'],
    })
    return payload.purpose === 'csrf'
  } catch {
    return false
  }
}

export function getCSRFTokenFromRequest(request: NextRequest): string | null {
  const headerToken = request.headers.get(CSRF_HEADER_NAME)
  if (headerToken) return headerToken
  return null
}

export async function setCSRFCookie(token: string) {
  const cookieStore = await cookies()
  cookieStore.set(CSRF_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    maxAge: TOKEN_EXPIRY / 1000,
    path: '/',
  })
}

export async function getCSRFCookie(): Promise<string | null> {
  const cookieStore = await cookies()
  const cookie = cookieStore.get(CSRF_COOKIE_NAME)
  return cookie?.value || null
}

export async function validateCSRF(request: NextRequest): Promise<{ valid: boolean; error?: string }> {
  if (request.method === 'GET' || request.method === 'HEAD' || request.method === 'OPTIONS') {
    return { valid: true }
  }

  const cookieToken = await getCSRFCookie()
  if (!cookieToken) {
    return { valid: false, error: 'No CSRF cookie found' }
  }

  const requestToken = getCSRFTokenFromRequest(request)
  if (!requestToken) {
    return { valid: false, error: 'No CSRF token in request' }
  }

  const [cookieValid, requestValid] = await Promise.all([
    verifyCSRFToken(cookieToken),
    verifyCSRFToken(requestToken),
  ])

  if (!cookieValid || !requestValid) {
    return { valid: false, error: 'Invalid CSRF token' }
  }

  if (!constantTimeEquals(cookieToken, requestToken)) {
    return { valid: false, error: 'CSRF token mismatch' }
  }

  return { valid: true }
}

export async function ensureCSRFToken(): Promise<string> {
  let token = await getCSRFCookie()

  if (!token || !(await verifyCSRFToken(token))) {
    token = await generateCSRFToken()
    await setCSRFCookie(token)
  }

  return token
}
