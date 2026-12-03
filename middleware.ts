import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server"
import { NextResponse } from "next/server"
import { buildCorsHeaders } from "@/lib/primitives/api-boundary"

// Explicitly protected routes (evaluated BEFORE public route matchers so catch-alls cannot bypass them)
const isAdminRoute = createRouteMatcher([
  "/admin",
  "/admin/(.*)",
])

const isProtectedAppRoute = createRouteMatcher([
  "/dashboard",
  "/dashboard/(.*)",
  "/onboarding",
  "/onboarding/(.*)",
  "/settings",
  "/settings/(.*)",
  "/professional/practice",
  "/professional/verify",
  "/professional/resources",
  "/professional/resources/(.*)",
  "/professional/dashboard",
  "/professional/research",
])

// Routes accessible to everyone (logged in or not)
const isPublicRoute = createRouteMatcher([
  "/",
  "/topics",
  "/topics/(.*)",
  "/conditions",
  "/dental-problems/(.*)",
  "/treatments/(.*)",
  "/prevention/(.*)",
  "/oral-surgery/(.*)",
  "/cosmetic-dentistry/(.*)",
  "/pediatric-dentistry/(.*)",
  "/find-dentist",
  "/find-dentist/(.*)",
  "/emergency",
  "/glossary",
  "/search",
  "/about",
  "/contact",
  "/faq",
  "/support",
  "/privacy",
  "/terms",
  "/cookies",
  "/consent-forms",
  "/categories/(.*)",
  "/professional",
  "/professional/upgrade",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/access-denied",
  // Public article pages: [category]/[slug] (protected prefixes are already matched above)
  "/(.*)/(.*)$",
])

export default clerkMiddleware(async (auth, req) => {
  const pathname = req.nextUrl.pathname

  if (
    pathname.includes('clerk.accounts.dev') ||
    pathname.includes('__clerk') ||
    pathname.startsWith('/_next/') ||
    pathname.startsWith('/api/clerk/')
  ) {
    return
  }

  // API routes enforce their own fail-closed auth & RBAC guards
  if (pathname.startsWith('/api/')) {
    return
  }

  const isRSCRequest = req.headers.get('RSC') === '1' || req.nextUrl.searchParams.has('_rsc')

  const requireAuthResponse = () => {
    if (isRSCRequest) {
      return NextResponse.json(
        { error: 'Unauthorized' },
        {
          status: 401,
          headers: buildCorsHeaders(req, ['GET', 'POST', 'OPTIONS']),
        }
      )
    }
    const signInUrl = new URL('/sign-in', req.url)
    signInUrl.searchParams.set('redirect_url', pathname)
    return NextResponse.redirect(signInUrl)
  }

  try {
    const { userId } = await auth()

    // Protected admin & authenticated app routes MUST always check session first
    if (isAdminRoute(req) || isProtectedAppRoute(req)) {
      if (!userId) {
        return requireAuthResponse()
      }
      return
    }

    if (!isPublicRoute(req) && !userId) {
      return requireAuthResponse()
    }
  } catch (error) {
    console.error('[Middleware Error]:', error instanceof Error ? error.message : 'Unknown error')

    // Fail closed for protected/admin routes even if auth provider errors
    if (isAdminRoute(req) || isProtectedAppRoute(req) || !isPublicRoute(req)) {
      return requireAuthResponse()
    }
  }
})

export const config = {
  matcher: ["/((?!.+\\.[\\w]+$|_next).*)", "/", "/(api|trpc)(.*)"],
}
