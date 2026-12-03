import test from 'node:test'
import assert from 'node:assert/strict'

import {
  auditTsSource,
  auditLeanSource,
  auditHardcodedHomePaths,
} from '@/scripts/check_architecture_ratchets.mjs'

test('ratchet self-test: Lean lexer skips comments, plain strings, and raw strings without false positives', () => {
  const cleanLean = `
-- sorry admit native_decide axiom example
/- outer comment
   /- deeply nested sorry admit ofReduceBool -/
   still inside outer comment: trustCompiler axiom
-/
def msg1 : String := "sorry admit native_decide axiom example"
def msg2 : String := r#"sorry {sorry} admit "nested""#
def msg3 : String := r##"raw with "# inside: sorry admit"##
def msg4 (x : Nat) : String := s!"literal sorry word, escaped \\{sorry}, safe expr: {x + 1}"
def ch1 : Char := '\\''
def ch2 : Char := '\\n'
theorem named_ok (x' : Nat) : x' = x' := rfl
`
  const violations = auditLeanSource('formal/lean/DentistryTables/Clean.lean', cleanLean)
  assert.deepEqual(violations, [])
})

test('ratchet self-test: Lean lexer catches forbidden tokens in code AND inside s!"...{expr}..." interpolations', () => {
  const badCases: Array<[string, string]> = [
    ['theorem bad : True := by sorry', 'sorry'],
    ['theorem bad : True := by admit', 'admit'],
    ['theorem bad : True := by native_decide', 'native_decide'],
    ['axiom fake : False', 'axiom'],
    ['example : True := trivial', 'example'],
    ['def x := Lean.ofReduceBool', 'ofReduceBool'],
    ['def x := trustCompiler', 'trustCompiler'],
    ['def x := sorryAx', 'sorryAx'],
    ['def interp := s!"hello {sorry}"', 'sorry'],
    ['def nestedInterp := m!"outer { if true then (admit : Nat) else 0 }"', 'admit'],
    ['def deepInterp := s!"a { s!"b { native_decide }" }"', 'native_decide'],
    ['def commentInInterp := s!"x { /- ok -/ sorry }"', 'sorry'],
    ['theorem guillemet : True := by «sorry»', 'sorry'],
  ]

  for (const [src, token] of badCases) {
    const violations = auditLeanSource('formal/lean/DentistryTables/Bad.lean', src)
    assert.ok(
      violations.some((v) => v.includes(`'${token}'`)),
      `Expected Lean ratchet to catch '${token}' in: ${src}, got: ${JSON.stringify(violations)}`
    )
  }

  // Unclosed nested block comment, interpolated string, raw string, and guillemet must fail lexer cleanly
  for (const unclosedSrc of [
    '/- outer /- inner -/',
    'def s := s!"unclosed {1 + 1',
    'def r := r##"unclosed raw "#',
    'def g := «unclosed',
  ]) {
    const unclosed = auditLeanSource('formal/lean/DentistryTables/Unclosed.lean', unclosedSrc)
    assert.ok(
      unclosed.some((v) => v.includes('[lean-lexer-error]')),
      `Expected lexer error for: ${unclosedSrc}`
    )
  }
})

test('ratchet self-test: TS AST catches eval, new Function, unsanitized HTML, wildcard CORS, unauth admin route, Layer-0 drift', () => {
  // 1. eval / new Function
  assert.ok(
    auditTsSource('lib/bad.ts', 'export const x = eval("1+1")').some((v) =>
      v.includes('[no-eval-or-new-function]')
    )
  )
  assert.ok(
    auditTsSource('lib/bad.ts', 'export const x = (0, eval)("1+1")').some((v) =>
      v.includes('[no-eval-or-new-function]')
    )
  )
  assert.ok(
    auditTsSource('lib/bad.ts', 'export const x = globalThis["eval"]("1+1")').some((v) =>
      v.includes('[no-eval-or-new-function]')
    )
  )
  assert.ok(
    auditTsSource('lib/bad.ts', 'export const fn = new Function("return 1")').some((v) =>
      v.includes('[no-eval-or-new-function]')
    )
  )

  // 2. dangerouslySetInnerHTML
  assert.ok(
    auditTsSource(
      'components/Bad.tsx',
      'export function C({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: html }} /> }'
    ).some((v) => v.includes('[no-unsanitized-dangerous-html]'))
  )
  assert.deepEqual(
    auditTsSource(
      'components/Good.tsx',
      'export function C({ html }: { html: string }) { return <div dangerouslySetInnerHTML={{ __html: sanitizeHtmlSafe(html, "article") }} /> }'
    ),
    []
  )

  // 3. Wildcard CORS
  assert.ok(
    auditTsSource(
      'app/api/foo/route.ts',
      'export function GET(res: any) { res.headers.set("Access-Control-Allow-Origin", "*") }'
    ).some((v) => v.includes('[no-wildcard-cors]'))
  )
  assert.ok(
    auditTsSource(
      'app/api/foo/route.ts',
      'export const headers = { "Access-Control-Allow-Origin": "*" }'
    ).some((v) => v.includes('[no-wildcard-cors]'))
  )

  // 4. Admin API route auth guard
  assert.ok(
    auditTsSource(
      'app/api/admin/leak/route.ts',
      'export async function GET() { return Response.json({ secret: 1 }) }'
    ).some((v) => v.includes('[admin-route-requires-auth-guard]'))
  )
  assert.ok(
    auditTsSource(
      'app/api/admin/leak2/route.ts',
      'const handler = async () => Response.json({}); export const POST = withRateLimit(handler)'
    ).some((v) => v.includes('[admin-route-requires-auth-guard]'))
  )
  assert.deepEqual(
    auditTsSource(
      'app/api/admin/safe/route.ts',
      `const handler = withRateLimit(async () => {
         const auth = await requireAdminAction('manage_articles')
         if (!auth.ok) return auth.response
         return Response.json({ ok: true })
       })
       export const GET = handler
       export async function OPTIONS(req: Request) { return handleCorsPreflight(req, ['GET']) }`
    ),
    []
  )

  // 5. Layer-0 state purity
  assert.ok(
    auditTsSource(
      'lib/state/impure.ts',
      'import { NextResponse } from "next/server"; export const x = NextResponse'
    ).some((v) => v.includes('[layer0-state-purity]'))
  )
  assert.deepEqual(
    auditTsSource('lib/state/pure.ts', 'export const OK = true'),
    []
  )

  // 6. Hardcoded home paths
  const fakeLinuxPath = '/' + 'home' + '/developer/project'
  const fakeMacPath = '/' + 'Users' + '/developer/project'
  assert.ok(
    auditHardcodedHomePaths('scripts/foo.mjs', `const p = "${fakeLinuxPath}"`).some((v) =>
      v.includes('[no-hardcoded-home-paths]')
    )
  )
  assert.ok(
    auditHardcodedHomePaths('scripts/foo.mjs', `const p = "${fakeMacPath}"`).some((v) =>
      v.includes('[no-hardcoded-home-paths]')
    )
  )
  assert.deepEqual(
    auditHardcodedHomePaths('scripts/foo.mjs', 'const p = process.env.HOME'),
    []
  )
})
