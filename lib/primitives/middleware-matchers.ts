/**
 * Pure, prefix-anchored route matcher helpers consumed by middleware.ts.
 * Never uses substring `.includes()` matching so user-controlled URL segments
 * (e.g., `/admin/articles/__clerk/edit` or `/admin/comments/clerk.accounts.dev`)
 * cannot bypass authentication or CORS enforcement.
 */

export function isClerkInternalPath(pathname: string): boolean {
  return (
    pathname.startsWith('/_next/') ||
    pathname.startsWith('/api/clerk/') ||
    pathname === '/__clerk' ||
    pathname.startsWith('/__clerk/')
  )
}
