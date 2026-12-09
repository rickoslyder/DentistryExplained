-- Lock down content_analytics and make glossary_term_stats security invoker
--
-- Resolves two Supabase Security Advisor ERROR findings:
--   1. public.content_analytics has Row Level Security disabled.
--   2. public.glossary_term_stats is a view using the default SECURITY DEFINER
--      behaviour, so it runs as its owner (postgres) instead of the caller.
--
-- Scope is intentionally limited to RLS/policies on content_analytics and the
-- security mode of glossary_term_stats. No data, table, function or auth
-- changes are made.

-- ---------------------------------------------------------------------------
-- 1. public.content_analytics: enable RLS and restrict access to service_role
-- ---------------------------------------------------------------------------
-- This table is an internal analytics rollup: it has 0 rows, no database
-- function or trigger writes to it, and the application never reads or writes
-- it at runtime (site analytics live in GA4/PostHog/Meta Pixel). Limiting it
-- to service_role is therefore safe and needs no anon insert policy.
ALTER TABLE public.content_analytics ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Service role full access" ON public.content_analytics;
CREATE POLICY "Service role full access"
  ON public.content_analytics
  FOR ALL
  TO service_role
  USING (true)
  WITH CHECK (true);

-- Defence in depth. RLS already denies every row to anon/authenticated because
-- no permissive policy targets them, but revoking write grants also blocks
-- writes if RLS were ever disabled or a permissive policy added later.
-- SELECT is deliberately left granted: under RLS it returns no rows, and it
-- keeps read access available for future analytics work.
REVOKE INSERT, UPDATE, DELETE ON public.content_analytics FROM anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. public.glossary_term_stats: evaluate with the caller's privileges
-- ---------------------------------------------------------------------------
-- Underlying RLS:
--   glossary_terms         RLS disabled; anon/authenticated already have SELECT.
--   glossary_interactions  RLS enabled; its SELECT policy exposes rows where
--                          user_id = auth.uid() OR user_id IS NULL.
-- All current interaction rows have user_id NULL, so anon and authenticated
-- already see the same aggregated results as the owner. security_invoker keeps
-- today's results while making the view honour the caller's RLS rather than
-- bypassing it.
ALTER VIEW public.glossary_term_stats SET (security_invoker = true);

-- ---------------------------------------------------------------------------
-- Rollback (commented out; run manually only to undo this change)
-- ---------------------------------------------------------------------------
-- ALTER VIEW public.glossary_term_stats RESET (security_invoker);
-- DROP POLICY IF EXISTS "Service role full access" ON public.content_analytics;
-- ALTER TABLE public.content_analytics DISABLE ROW LEVEL SECURITY;
-- GRANT INSERT, UPDATE, DELETE ON public.content_analytics TO anon, authenticated;
