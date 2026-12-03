#!/usr/bin/env node
/**
 * Architecture & Security Ratchet Checker for DentistryExplained.
 *
 * Uses the TypeScript Compiler API AST (not fragile regexes) for TS/TSX rules
 * and a full Lean 4 lexer (handling line comments, arbitrarily nested block
 * comments, raw strings r#*"..."#*, and interpolated strings s!"... {expr} ..."
 * without blanking embedded expressions) for Lean proof rules.
 */

import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import ts from 'typescript'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')

const EXCLUDED_DIRS = new Set([
  'node_modules',
  '.next',
  '.lake',
  '__pycache__',
  'states',
  '.git',
  '.vercel',
  'coverage',
  'dist',
])

const APPROVED_HTML_SANITIZERS = new Set([
  'sanitizeHtmlSafe',
  'sanitizeHtml',
  'sanitizeArticleContent',
  'sanitizeEmailTemplate',
  'sanitizeUserContent',
])

const APPROVED_ADMIN_GUARDS = new Set([
  'requireAdminAction',
  'requireAdmin',
  'requireEditor',
  'requireModerator',
  'withAdminAuth',
])

const HTTP_METHODS_REQUIRING_ADMIN_AUTH = new Set([
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
])

const FORBIDDEN_LEAN_TOKENS = new Set([
  'sorry',
  'admit',
  'sorryAx',
  'ofReduceBool',
  'trustCompiler',
  'native_decide',
  'axiom',
  'partial',
  'unsafe',
  'example',
])

const FORBIDDEN_STATE_IMPORT_PREFIXES = [
  'next/',
  '@clerk/',
  '@supabase/',
  '@/app/',
  '@/components/',
  '@/hooks/',
  '@/lib/primitives/',
  'react',
]

const HARDCODED_HOME_RE = new RegExp(
  '(?:^|[\\s"\'`(=:,])/(?:' + 'home' + '|' + 'Users' + ')/[A-Za-z0-9._-]+/'
)

const EXPECTED_TLA_JAR_NAME = 'tla2tools-v1.7.4.jar'
const EXPECTED_TLA_SHA256 =
  '936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88'

function getLineCol(sourceFile, pos) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos)
  return `${line + 1}:${character + 1}`
}

function unwrapExpr(expr) {
  let curr = expr
  while (
    curr &&
    (ts.isParenthesizedExpression(curr) ||
      ts.isAsExpression(curr) ||
      ts.isTypeAssertionExpression(curr) ||
      ts.isNonNullExpression(curr) ||
      ts.isSatisfiesExpression(curr))
  ) {
    curr = curr.expression
  }
  return curr
}

function getCalleeIdentifier(expr) {
  const unwrapped = unwrapExpr(expr)
  if (!unwrapped) return null
  if (ts.isIdentifier(unwrapped)) return unwrapped.text
  if (ts.isPropertyAccessExpression(unwrapped)) return unwrapped.name.text
  if (
    ts.isElementAccessExpression(unwrapped) &&
    unwrapped.argumentExpression &&
    (ts.isStringLiteral(unwrapped.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped.argumentExpression))
  ) {
    return unwrapped.argumentExpression.text
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.CommaToken) {
    return getCalleeIdentifier(unwrapped.right)
  }
  return null
}

function collectTopLevelBindings(sf) {
  const bindings = new Map()
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      bindings.set(stmt.name.text, stmt)
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          bindings.set(decl.name.text, decl.initializer)
        }
      }
    }
  }
  return bindings
}

function subtreeCallsAny(node, allowedNames, topLevelBindings = new Map()) {
  let found = false
  const visitedBindings = new Set()
  function visit(n) {
    if (found) return
    if (ts.isCallExpression(n)) {
      const name = getCalleeIdentifier(n.expression)
      if (name && allowedNames.has(name)) {
        found = true
        return
      }
    }
    if (ts.isIdentifier(n)) {
      const target = topLevelBindings.get(n.text)
      if (target && !visitedBindings.has(n.text)) {
        visitedBindings.add(n.text)
        visit(target)
      }
    }
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

function hasExportModifier(node) {
  if (!ts.canHaveModifiers(node)) return false
  const mods = ts.getModifiers(node)
  return Boolean(mods && mods.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
}

function isStringLiteralEqual(node, expected, caseInsensitive = false) {
  const unwrapped = unwrapExpr(node)
  if (!unwrapped) return false
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return caseInsensitive
      ? unwrapped.text.toLowerCase() === expected.toLowerCase()
      : unwrapped.text === expected
  }
  return false
}

function getPropertyKeyName(propName) {
  if (!propName) return null
  if (ts.isIdentifier(propName) || ts.isStringLiteral(propName) || ts.isNoSubstitutionTemplateLiteral(propName)) {
    return propName.text
  }
  return null
}

/**
 * Audit a TypeScript / TSX file using the TypeScript Compiler API AST.
 * Returns an array of violation strings.
 */
export function auditTsSource(filePath, sourceText) {
  const violations = []
  const normalizedPath = filePath.replace(/\\/g, '/')
  const scriptKind = normalizedPath.endsWith('.tsx')
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS
  const sf = ts.createSourceFile(
    normalizedPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind
  )

  const isAdminRoute =
    /(?:^|\/)app\/api\/admin\/.+\/route\.ts$/.test(normalizedPath) ||
    /(?:^|\/)app\/api\/admin\/route\.ts$/.test(normalizedPath)

  const isAdminAnalyticsRoute =
    /(?:^|\/)app\/api\/analytics\/.+\/route\.ts$/.test(normalizedPath) &&
    !/(?:^|\/)app\/api\/analytics\/performance\/collect\/route\.ts$/.test(normalizedPath)

  const requiresAdminGuard = isAdminRoute || isAdminAnalyticsRoute
  const isStateFile = /(?:^|\/)lib\/state\/.+\.ts$/.test(normalizedPath)
  const topLevelBindings = requiresAdminGuard ? collectTopLevelBindings(sf) : new Map()

  function visit(node) {
    // 1. Forbid eval(...) and new Function(...) / Function(...)
    if (ts.isCallExpression(node)) {
      const callee = getCalleeIdentifier(node.expression)
      if (callee === 'eval' || callee === 'Function') {
        violations.push(
          `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} calls forbidden ${callee}()`
        )
      }
      // Check headers.set('Access-Control-Allow-Origin', '*')
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'set' || node.expression.name.text === 'append') &&
        node.arguments.length >= 2 &&
        isStringLiteralEqual(node.arguments[0], 'Access-Control-Allow-Origin', true) &&
        isStringLiteralEqual(node.arguments[1], '*')
      ) {
        violations.push(
          `[no-wildcard-cors] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} sets Access-Control-Allow-Origin to '*'`
        )
      }
    }

    if (ts.isNewExpression(node)) {
      const callee = getCalleeIdentifier(node.expression)
      if (callee === 'Function') {
        violations.push(
          `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} constructs forbidden new Function()`
        )
      }
    }

    // 2. Forbid wildcard Access-Control-Allow-Origin: '*' in object literals
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyKeyName(node.name)
      if (
        key &&
        key.toLowerCase() === 'access-control-allow-origin' &&
        isStringLiteralEqual(node.initializer, '*')
      ) {
        violations.push(
          `[no-wildcard-cors] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} sets Access-Control-Allow-Origin to '*'`
        )
      }
    }

    // 3. Enforce strict sanitization on every JSX dangerouslySetInnerHTML
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'dangerouslySetInnerHTML'
    ) {
      let ok = false
      if (node.initializer && ts.isJsxExpression(node.initializer) && node.initializer.expression) {
        const obj = unwrapExpr(node.initializer.expression)
        if (ts.isObjectLiteralExpression(obj)) {
          for (const prop of obj.properties) {
            if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === '__html') {
              const init = unwrapExpr(prop.initializer)
              if (init && ts.isCallExpression(init)) {
                const fnName = getCalleeIdentifier(init.expression)
                if (fnName && APPROVED_HTML_SANITIZERS.has(fnName)) {
                  ok = true
                }
              }
            }
          }
        }
      }
      if (!ok) {
        violations.push(
          `[no-unsanitized-dangerous-html] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} dangerouslySetInnerHTML must wrap __html directly in an approved sanitizer (${[...APPROVED_HTML_SANITIZERS].join(', ')})`
        )
      }
    }

    // 4. Layer-0 purity ratchet for lib/state/**
    if (isStateFile && ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (
          FORBIDDEN_STATE_IMPORT_PREFIXES.some(
            (prefix) => spec === prefix || spec.startsWith(prefix)
          )
        ) {
          violations.push(
            `[layer0-state-purity] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} imports forbidden non-Layer-0 module '${spec}'`
          )
        }
      }
    }

    // 5. Every exported HTTP handler in app/api/admin/**/route.ts (and admin analytics routes) must enforce canonical admin auth guard
    if (requiresAdminGuard) {
      if (
        ts.isFunctionDeclaration(node) &&
        hasExportModifier(node) &&
        node.name &&
        HTTP_METHODS_REQUIRING_ADMIN_AUTH.has(node.name.text)
      ) {
        if (!subtreeCallsAny(node, APPROVED_ADMIN_GUARDS, topLevelBindings)) {
          violations.push(
            `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} exported ${node.name.text} handler does not invoke a canonical admin auth guard`
          )
        }
      } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
        for (const decl of node.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            HTTP_METHODS_REQUIRING_ADMIN_AUTH.has(decl.name.text)
          ) {
            if (
              !decl.initializer ||
              !subtreeCallsAny(decl.initializer, APPROVED_ADMIN_GUARDS, topLevelBindings)
            ) {
              violations.push(
                `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, decl.getStart(sf))} exported ${decl.name.text} handler does not invoke a canonical admin auth guard`
              )
            }
          }
        }
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)
  return violations
}

/**
 * Full explicit state-stack Lean 4 lexer.
 *
 * Properly handles:
 *  - line comments: -- ...
 *  - arbitrarily nested block comments: /- ... /- ... -/ ... -/
 *  - raw strings: r#*"..."#* (never interpolated)
 *  - string interpolation macros: <ident>!"... {expr} ..." (explicit state stack
 *    emitting tokens for {expr} with arbitrarily nested braces/strings/comments)
 *  - standard double-quoted strings: "..." (with escape handling)
 *  - character literals: 'a', '\n', '\'', '\x41', '\u0041' (distinct from prime suffixes like x')
 *  - guillemet-escaped identifiers: «...»
 *
 * Returns { tokens: Array<{ text: string, line: number, col: number }>, errors: string[] }.
 */
export function lexLeanTokens(sourceText) {
  const tokens = []
  const errors = []
  const n = sourceText.length
  let i = 0
  let line = 1
  let col = 1

  const stack = [{ kind: 'code', braceDepth: 0, stopAtBraceZero: false, startLine: 1, startCol: 1 }]

  function advance(count = 1) {
    for (let k = 0; k < count && i < n; k++) {
      if (sourceText[i] === '\n') {
        line += 1
        col = 1
      } else {
        col += 1
      }
      i += 1
    }
  }

  function isIdentStart(ch) {
    return (ch >= 'A' && ch <= 'Z') || (ch >= 'a' && ch <= 'z') || ch === '_'
  }

  function isIdentCont(ch) {
    return (
      isIdentStart(ch) ||
      (ch >= '0' && ch <= '9') ||
      ch === '\'' ||
      ch === '?' ||
      ch === '!'
    )
  }

  function tryMatchRawStringHeader() {
    // At current position i, sourceText[i] === 'r'
    let j = i + 1
    let hashes = 0
    while (j < n && sourceText[j] === '#') {
      hashes += 1
      j += 1
    }
    if (j >= n || sourceText[j] !== '"') {
      return null
    }
    return { hashes, headerLen: 1 + hashes + 1 }
  }

  while (i < n) {
    const state = stack[stack.length - 1]
    const ch = sourceText[i]
    const next = sourceText[i + 1]

    if (state.kind === 'block_comment') {
      if (ch === '/' && next === '-') {
        state.depth += 1
        advance(2)
      } else if (ch === '-' && next === '/') {
        state.depth -= 1
        advance(2)
        if (state.depth === 0) {
          stack.pop()
        }
      } else {
        advance()
      }
      continue
    }

    if (state.kind === 'plain_string') {
      if (ch === '\\') {
        advance(Math.min(2, n - i))
      } else if (ch === '"') {
        advance()
        stack.pop()
      } else {
        advance()
      }
      continue
    }

    if (state.kind === 'raw_string') {
      if (ch === '"') {
        let matched = true
        for (let k = 0; k < state.hashes; k++) {
          if (sourceText[i + 1 + k] !== '#') {
            matched = false
            break
          }
        }
        if (matched) {
          advance(1 + state.hashes)
          stack.pop()
          continue
        }
      }
      advance()
      continue
    }

    if (state.kind === 'interp_string') {
      if (ch === '\\') {
        advance(Math.min(2, n - i))
      } else if (ch === '"') {
        advance()
        stack.pop()
      } else if (ch === '{') {
        const startLine = line
        const startCol = col
        advance()
        stack.push({
          kind: 'code',
          braceDepth: 1,
          stopAtBraceZero: true,
          startLine,
          startCol,
        })
      } else {
        advance()
      }
      continue
    }

    // state.kind === 'code'
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      advance()
      continue
    }

    // Line comment
    if (ch === '-' && next === '-') {
      while (i < n && sourceText[i] !== '\n') {
        advance()
      }
      continue
    }

    // Nested block comment
    if (ch === '/' && next === '-') {
      const startLine = line
      const startCol = col
      advance(2)
      stack.push({ kind: 'block_comment', depth: 1, startLine, startCol })
      continue
    }

    // Braces (track depth inside interpolated expressions)
    if (ch === '{') {
      if (state.stopAtBraceZero) state.braceDepth += 1
      advance()
      continue
    }
    if (ch === '}') {
      if (state.stopAtBraceZero) {
        state.braceDepth -= 1
        advance()
        if (state.braceDepth === 0) {
          stack.pop()
        }
        continue
      }
      advance()
      continue
    }

    // Guillemet-escaped identifier «...»
    if (ch === '«') {
      const startLine = line
      const startCol = col
      advance()
      const innerStart = i
      while (i < n && sourceText[i] !== '»') {
        advance()
      }
      if (i >= n) {
        errors.push(`Unclosed Lean guillemet identifier starting at ${startLine}:${startCol}`)
        break
      }
      const inner = sourceText.slice(innerStart, i)
      advance() // consume '»'
      tokens.push({ text: inner, line: startLine, col: startCol })
      continue
    }

    // Raw string r#*"..."#*
    if (ch === 'r' && (next === '"' || next === '#')) {
      const rawHdr = tryMatchRawStringHeader()
      if (rawHdr) {
        const startLine = line
        const startCol = col
        advance(rawHdr.headerLen)
        stack.push({ kind: 'raw_string', hashes: rawHdr.hashes, startLine, startCol })
        continue
      }
    }

    // Plain string literal
    if (ch === '"') {
      const startLine = line
      const startCol = col
      advance()
      stack.push({ kind: 'plain_string', startLine, startCol })
      continue
    }

    // Character literal: 'a', '\n', '\'', '\x41', '\u0041'
    if (ch === '\'') {
      if (next === '\\') {
        let j = i + 2
        while (j < n && sourceText[j] !== '\'' && sourceText[j] !== '\n' && j - i <= 8) {
          j += 1
        }
        if (j < n && sourceText[j] === '\'') {
          advance(j - i + 1)
          continue
        }
      } else if (next && next !== '\'' && next !== '\n' && i + 2 < n && sourceText[i + 2] === '\'') {
        advance(3)
        continue
      }
      advance()
      continue
    }

    // Identifier or string interpolation macro (<ident>!"...")
    if (isIdentStart(ch)) {
      const startLine = line
      const startCol = col
      const startIdx = i
      advance()
      while (i < n && isIdentCont(sourceText[i])) {
        advance()
      }
      const ident = sourceText.slice(startIdx, i)

      // String interpolation macro: ident!"..." (e.g. s!"...", m!"...", f!"...")
      if (ident.endsWith('!') && sourceText[i] === '"') {
        const strLine = line
        const strCol = col
        advance() // consume '"'
        stack.push({ kind: 'interp_string', startLine: strLine, startCol: strCol })
        continue
      }

      tokens.push({ text: ident, line: startLine, col: startCol })
      continue
    }

    advance()
  }

  // Report any unclosed state remaining on the stack
  for (let idx = stack.length - 1; idx >= 1; idx--) {
    const unclosed = stack[idx]
    if (unclosed.kind === 'block_comment') {
      errors.push(`Unclosed Lean block comment starting at ${unclosed.startLine}:${unclosed.startCol}`)
    } else if (unclosed.kind === 'plain_string') {
      errors.push(`Unclosed Lean string literal starting at ${unclosed.startLine}:${unclosed.startCol}`)
    } else if (unclosed.kind === 'raw_string') {
      errors.push(`Unclosed Lean raw string starting at ${unclosed.startLine}:${unclosed.startCol}`)
    } else if (unclosed.kind === 'interp_string') {
      errors.push(`Unclosed Lean interpolated string starting at ${unclosed.startLine}:${unclosed.startCol}`)
    } else if (unclosed.kind === 'code' && unclosed.stopAtBraceZero) {
      errors.push(`Unclosed '{' inside Lean interpolated string at ${unclosed.startLine}:${unclosed.startCol}`)
    }
  }

  return { tokens, errors }
}

/**
 * Audit a Lean 4 file for forbidden proof-bypassing tokens using the full Lean lexer.
 */
export function auditLeanSource(filePath, sourceText) {
  const normalizedPath = filePath.replace(/\\/g, '/')
  const { tokens, errors } = lexLeanTokens(sourceText)
  const violations = errors.map(
    (err) => `[lean-lexer-error] ${normalizedPath}: ${err}`
  )

  for (const tok of tokens) {
    if (FORBIDDEN_LEAN_TOKENS.has(tok.text)) {
      violations.push(
        `[lean-forbidden-token] ${normalizedPath}:${tok.line}:${tok.col} contains forbidden Lean token '${tok.text}'`
      )
    }
  }

  return violations
}

export function auditHardcodedHomePaths(filePath, sourceText) {
  const normalizedPath = filePath.replace(/\\/g, '/')
  const violations = []
  const lines = sourceText.split(/\r?\n/)
  for (let idx = 0; idx < lines.length; idx++) {
    if (HARDCODED_HOME_RE.test(lines[idx])) {
      violations.push(
        `[no-hardcoded-home-paths] ${normalizedPath}:${idx + 1} contains hardcoded user home path`
      )
    }
  }
  return violations
}

function walkFiles(dirPath, extensions) {
  const results = []
  if (!fs.existsSync(dirPath)) return results
  const entries = fs.readdirSync(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (EXCLUDED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkFiles(fullPath, extensions))
    } else if (entry.isFile()) {
      if (!extensions || extensions.some((ext) => entry.name.endsWith(ext))) {
        results.push(fullPath)
      }
    }
  }
  return results
}

function auditTlaPinning() {
  const violations = []
  const runnerPath = path.join(REPO_ROOT, 'scripts', 'run_tla.py')
  if (!fs.existsSync(runnerPath)) {
    violations.push('[tla-pinning] Missing scripts/run_tla.py')
    return violations
  }
  const content = fs.readFileSync(runnerPath, 'utf8')
  if (!content.includes(EXPECTED_TLA_JAR_NAME)) {
    violations.push(
      `[tla-pinning] scripts/run_tla.py must pin ${EXPECTED_TLA_JAR_NAME}`
    )
  }
  if (!content.includes(EXPECTED_TLA_SHA256)) {
    violations.push(
      `[tla-pinning] scripts/run_tla.py must verify SHA256 ${EXPECTED_TLA_SHA256}`
    )
  }
  if (/["']-deadlock["']/.test(content)) {
    violations.push(
      '[tla-no-deadlock-masking] scripts/run_tla.py must not pass -deadlock to TLC'
    )
  }
  return violations
}

function auditLeanAxiomAuditIntegrity() {
  const violations = []
  const auditPath = path.join(REPO_ROOT, 'formal', 'lean', 'AxiomAudit.lean')
  if (!fs.existsSync(auditPath)) {
    violations.push('[lean-axiom-audit] Missing formal/lean/AxiomAudit.lean')
    return violations
  }
  const content = fs.readFileSync(auditPath, 'utf8')
  const requiredMarkers = [
    'getModuleIdxFor?',
    '.thmInfo',
    '.defnInfo',
    '.opaqueInfo',
    '.axiomInfo',
    '.inductInfo',
    '.ctorInfo',
    '.recInfo',
  ]
  for (const marker of requiredMarkers) {
    if (!content.includes(marker)) {
      violations.push(
        `[lean-axiom-audit] formal/lean/AxiomAudit.lean must audit '${marker}'`
      )
    }
  }
  if (/if\s+declName\.isInternal\s+then\s+continue/.test(content)) {
    violations.push(
      '[lean-axiom-audit] formal/lean/AxiomAudit.lean must not skip _private.* declarations via declName.isInternal'
    )
  }
  return violations
}

function auditStateTableExportSync() {
  const violations = []
  try {
    execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, 'scripts', 'export_state_tables.mjs'), '--check'],
      { cwd: REPO_ROOT, stdio: 'pipe' }
    )
  } catch (err) {
    const stderr = err?.stderr ? String(err.stderr).trim() : String(err)
    violations.push(`[lean-state-sync] export_state_tables.mjs --check failed: ${stderr}`)
  }
  return violations
}

export function runAllRatchets() {
  const violations = []

  // 1. TS / TSX AST Ratchets
  const tsRoots = ['app', 'lib', 'components', 'hooks']
  let tsFileCount = 0
  let adminRouteCount = 0
  for (const dir of tsRoots) {
    const files = walkFiles(path.join(REPO_ROOT, dir), ['.ts', '.tsx'])
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/')
      const src = fs.readFileSync(file, 'utf8')
      tsFileCount += 1
      if (/(?:^|\/)app\/api\/admin\/.+\/route\.ts$/.test(rel)) {
        adminRouteCount += 1
      }
      violations.push(...auditTsSource(rel, src))
      violations.push(...auditHardcodedHomePaths(rel, src))
    }
  }

  // Also audit middleware.ts
  const middlewarePath = path.join(REPO_ROOT, 'middleware.ts')
  if (fs.existsSync(middlewarePath)) {
    tsFileCount += 1
    const src = fs.readFileSync(middlewarePath, 'utf8')
    violations.push(...auditTsSource('middleware.ts', src))
    violations.push(...auditHardcodedHomePaths('middleware.ts', src))
  }

  // 2. Hardcoded home paths across scripts/ and formal/
  for (const dir of ['scripts', 'formal']) {
    const files = walkFiles(path.join(REPO_ROOT, dir), [
      '.ts',
      '.tsx',
      '.js',
      '.mjs',
      '.py',
      '.lean',
      '.tla',
      '.cfg',
      '.toml',
    ])
    for (const file of files) {
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/')
      const src = fs.readFileSync(file, 'utf8')
      violations.push(...auditHardcodedHomePaths(rel, src))
    }
  }

  // 3. Lean 4 Lexer Ratchets
  const leanFiles = walkFiles(path.join(REPO_ROOT, 'formal', 'lean'), ['.lean'])
  for (const file of leanFiles) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/')
    const src = fs.readFileSync(file, 'utf8')
    violations.push(...auditLeanSource(rel, src))
  }

  // 4. TLA+ pinning (without -deadlock), AxiomAudit integrity & Lean generated table sync
  violations.push(...auditTlaPinning())
  violations.push(...auditLeanAxiomAuditIntegrity())
  violations.push(...auditStateTableExportSync())

  return {
    violations,
    stats: {
      tsFileCount,
      adminRouteCount,
      leanFileCount: leanFiles.length,
    },
  }
}

const isMain =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url

if (isMain) {
  const { violations, stats } = runAllRatchets()
  if (violations.length > 0) {
    console.error(
      `[Ratchets] FAIL: ${violations.length} violation(s) detected:`
    )
    for (const v of violations) {
      console.error(`  - ${v}`)
    }
    process.exit(1)
  }
  console.log(
    `[Ratchets] PASS: ${stats.tsFileCount} TS/TSX files (${stats.adminRouteCount} admin API routes), ` +
      `${stats.leanFileCount} Lean files, TLA+ SHA256 pin & Lean table sync verified with 0 violations.`
  )
}
