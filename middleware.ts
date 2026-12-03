import { clerkMiddleware, createRouteMatcher } from "@clerk/nextjs/server"
import { NextResponse } from "next/server"
import { buildCorsHeaders } from "@/lib/primitives/api-boundary"
import { isClerkInternalPath } from "@/lib/primitives/middleware-matchers"

export { isClerkInternalPath }

// Explicitly protected routes (evaluated BEFORE public route matchers so catch-alls cannot bypass them)
const isAdminRoute = createRouteMatcher([
  "/admin",
  "/admin/(.*)",
])

const isPublicProfessionalRoute = createRouteMatcher([
  "/professional",
  "/professional/upgrade",
])

const isProtectedAppRoute = createRouteMatcher([
  "/dashboard",
  "/dashboard/(.*)",
  "/onboarding",
  "/onboarding/(.*)",
  "/settings",
  "/settings/(.*)",
  "/professional/(.*)",
])

// Routes accessible to everyone (logged in or not) — strictly scoped (no blind 2-segment catch-all)
const isPublicRoute = createRouteMatcher([
  "/",
  "/topics",
  "/topics/(.*)",
  "/conditions",
  "/conditions/(.*)",
  "/dental-problems",
  "/dental-problems/(.*)",
  "/treatments",
  "/treatments/(.*)",
  "/prevention",
  "/prevention/(.*)",
  "/oral-surgery",
  "/oral-surgery/(.*)",
  "/cosmetic-dentistry",
  "/cosmetic-dentistry/(.*)",
  "/pediatric-dentistry",
  "/pediatric-dentistry/(.*)",
  "/orthodontics/(.*)",
  "/periodontics/(.*)",
  "/endodontics/(.*)",
  "/prosthodontics/(.*)",
  "/general-dentistry/(.*)",
  "/oral-hygiene/(.*)",
  "/dental-anatomy/(.*)",
  "/emergency-care/(.*)",
  "/articles/(.*)",
  "/find-dentist",
  "/find-dentist/(.*)",
  "/emergency",
  "/glossary",
  "/glossary/(.*)",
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
  "/resources",
  "/resources/(.*)",
  "/professional",
  "/professional/upgrade",
  "/sign-in(.*)",
  "/sign-up(.*)",
  "/forgot-password(.*)",
  "/reset-password(.*)",
  "/access-denied",
])

export default clerkMiddleware(async (auth, req) => {
  const pathname = req.nextUrl.pathname

  // Strict prefix checks ONLY — never pathname.includes('__clerk') or pathname.includes('clerk.accounts.dev')
  if (isClerkInternalPath(pathname)) {
    return
  }

  // API routes enforce their own fail-closed auth & RBAC guards
  if (pathname.startsWith("/api/")) {
    return
  }

  const isRSCRequest = req.headers.get("RSC") === "1" || req.nextUrl.searchParams.has("_rsc")

  const requireAuthResponse = () => {
    if (isRSCRequest) {
      return NextResponse.json(
        { error: "Unauthorized" },
        {
          status: 401,
          headers: buildCorsHeaders(req, ["GET", "POST", "OPTIONS"]),
        }
      )
    }
    const signInUrl = new URL("/sign-in", req.url)
    signInUrl.searchParams.set("redirect_url", pathname)
    return NextResponse.redirect(signInUrl)
  }

  const isProtected =
    isAdminRoute(req) ||
    (isProtectedAppRoute(req) && !isPublicProfessionalRoute(req))

  try {
    const { userId } = await auth()

    // Protected admin & authenticated app routes MUST always check session first
    if (isProtected) {
      if (!userId) {
        return requireAuthResponse()
      }
      return
    }

    if (!isPublicRoute(req) && !userId) {
      return requireAuthResponse()
    }
  } catch (error) {
    console.error("[Middleware Error]:", error instanceof Error ? error.message : "Unknown error")

    // Fail closed for protected/admin routes even if auth provider errors
    if (isProtected || !isPublicRoute(req)) {
      return requireAuthResponse()
    }
  }
})

export const config = {
  matcher: ["/((?!.+\\.[\\w]+$|_next).*)", "/", "/(api|trpc)(.*)"],
}
