#!/usr/bin/env node
/**
 * Architecture & Security Ratchet Checker for DentistryExplained.
 *
 * Uses the TypeScript Compiler API AST (not fragile regexes) for TS/TSX rules
 * and a full Lean 4 lexer (handling line comments, arbitrarily nested block
 * comments, raw strings r#*"..."#*, interpolated strings s! " ... {expr} ..."
 * including intervening whitespace/comments, escaped char literals '\'', and
 * astral Unicode surrogate-pair char literals '😀') for Lean proof rules.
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

const CHECKED_ADMIN_GUARD_CALLS = new Set([
  'requireAdminAction',
  'requireAdmin',
  'requireEditor',
  'requireModerator',
])

const WRAPPER_ADMIN_GUARDS = new Set([
  'withAdminAuth',
])

const PAGE_ADMIN_GUARDS = new Set([
  'requireAdminPageAction',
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

const EXPECTED_ELAN_VERSION = 'v4.2.4'
const EXPECTED_ELAN_SHA256 =
  '42b94d4244e8353142c456ec0e4ca6528fd898a6c604d4059f494e706e431f63'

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

function getMemberAccessName(node) {
  if (ts.isPropertyAccessExpression(node)) {
    return node.name.text
  }
  if (
    ts.isElementAccessExpression(node) &&
    node.argumentExpression &&
    (ts.isStringLiteral(node.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
  ) {
    return node.argumentExpression.text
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

function collectConstStringBindings(sf) {
  const bindings = new Map()
  function visit(node) {
    if (ts.isVariableStatement(node)) {
      const isConst = (node.declarationList.flags & ts.NodeFlags.Const) !== 0
      if (isConst) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {
            const val = resolveStaticString(decl.initializer, bindings)
            if (val !== null) {
              bindings.set(decl.name.text, val)
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.parent && (node.parent.flags & ts.NodeFlags.Const) !== 0) {
      if (ts.isIdentifier(node.name) && node.initializer && !bindings.has(node.name.text)) {
        const val = resolveStaticString(node.initializer, bindings)
        if (val !== null) {
          bindings.set(node.name.text, val)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return bindings
}

function resolveStaticString(node, constStrings, seen = new Set()) {
  const unwrapped = unwrapExpr(node)
  if (!unwrapped) return null
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text
  }
  if (ts.isIdentifier(unwrapped)) {
    if (seen.has(unwrapped.text)) return null
    if (constStrings && constStrings.has(unwrapped.text)) {
      return constStrings.get(unwrapped.text)
    }
    return null
  }
  if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveStaticString(unwrapped.left, constStrings, seen)
    const right = resolveStaticString(unwrapped.right, constStrings, seen)
    if (left !== null && right !== null) return left + right
    return null
  }
  if (ts.isTemplateExpression(unwrapped)) {
    let acc = unwrapped.head.text
    for (const span of unwrapped.templateSpans) {
      const val = resolveStaticString(span.expression, constStrings, seen)
      if (val === null) return null
      acc += val + span.literal.text
    }
    return acc
  }
  return null
}

function isStaticStringEqual(node, expected, constStrings, caseInsensitive = false) {
  const resolved = resolveStaticString(node, constStrings)
  if (resolved === null) return false
  return caseInsensitive
    ? resolved.toLowerCase() === expected.toLowerCase()
    : resolved === expected
}

function hasUseClientDirective(sf) {
  for (const stmt of sf.statements) {
    if (ts.isExpressionStatement(stmt) && ts.isStringLiteral(stmt.expression)) {
      if (stmt.expression.text === 'use client') return true
    } else {
      break
    }
  }
  return false
}

function isInTypePosition(node) {
  let curr = node.parent
  while (curr) {
    if (
      ts.isTypeNode(curr) ||
      ts.isTypeAliasDeclaration(curr) ||
      ts.isInterfaceDeclaration(curr) ||
      ts.isTypeParameterDeclaration(curr)
    ) {
      return true
    }
    curr = curr.parent
  }
  return false
}

function subtreeHasReturnOrThrow(node) {
  let found = false
  function visit(n) {
    if (found) return
    if (ts.isReturnStatement(n) || ts.isThrowStatement(n)) {
      found = true
      return
    }
    // Do not descend into nested function declarations/arrows
    if (ts.isFunctionLike(n)) return
    ts.forEachChild(n, visit)
  }
  visit(node)
  return found
}

function conditionChecksGuardOk(cond, guardVarName, destructuredOkName) {
  let found = false
  function visit(n) {
    if (found) return
    const u = unwrapExpr(n)
    if (!u) return
    if (guardVarName) {
      if (
        ts.isPropertyAccessExpression(u) &&
        ts.isIdentifier(u.expression) &&
        u.expression.text === guardVarName &&
        u.name.text === 'ok'
      ) {
        found = true
        return
      }
      if (
        ts.isElementAccessExpression(u) &&
        ts.isIdentifier(u.expression) &&
        u.expression.text === guardVarName &&
        u.argumentExpression &&
        (ts.isStringLiteral(u.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(u.argumentExpression)) &&
        u.argumentExpression.text === 'ok'
      ) {
        found = true
        return
      }
    }
    if (destructuredOkName && ts.isIdentifier(u) && u.text === destructuredOkName) {
      found = true
      return
    }
    ts.forEachChild(u, visit)
  }
  visit(cond)
  return found
}

function enclosingBlockEnforcesGuard(declNode, guardVarName, destructuredOkName) {
  // Walk up from VariableDeclaration to enclosing Block / SourceFile
  let scope = declNode.parent
  while (scope && !ts.isBlock(scope) && !ts.isSourceFile(scope)) {
    scope = scope.parent
  }
  if (!scope) return false

  let enforced = false
  function visit(n) {
    if (enforced) return
    if (ts.isIfStatement(n)) {
      if (conditionChecksGuardOk(n.expression, guardVarName, destructuredOkName)) {
        if (
          subtreeHasReturnOrThrow(n.thenStatement) ||
          (n.elseStatement && subtreeHasReturnOrThrow(n.elseStatement))
        ) {
          enforced = true
          return
        }
      }
    }
    if (n !== scope && ts.isFunctionLike(n)) return
    ts.forEachChild(n, visit)
  }
  visit(scope)
  return enforced
}

/**
 * Verifies that a handler AST subtree invokes a canonical admin auth guard
 * AND actually checks/enforces its result (rejects `void requireAdminAction(...)`
 * and unchecked `await requireAdminAction(...)`).
 */
function hasCheckedAdminGuard(node, topLevelBindings = new Map(), allowPageGuard = false) {
  let found = false
  const visitedBindings = new Set()

  function isGuardCallEnforced(callNode, name) {
    if (WRAPPER_ADMIN_GUARDS.has(name)) {
      return true
    }
    if (allowPageGuard && PAGE_ADMIN_GUARDS.has(name)) {
      // requireAdminPageAction calls next/navigation redirect() on failure (never returns).
      // Still reject explicit `void` discarding only if not awaited? Actually `await requireAdminPageAction(...)`
      // is an ExpressionStatement and redirects/throws on unauthorized.
      return true
    }
    if (!CHECKED_ADMIN_GUARD_CALLS.has(name)) {
      return false
    }

    // Walk up through await / parens / type assertions
    let curr = callNode
    while (
      curr.parent &&
      (ts.isAwaitExpression(curr.parent) ||
        ts.isParenthesizedExpression(curr.parent) ||
        ts.isAsExpression(curr.parent) ||
        ts.isNonNullExpression(curr.parent) ||
        ts.isSatisfiesExpression(curr.parent))
    ) {
      curr = curr.parent
    }

    const parent = curr.parent
    if (!parent) return false

    // Explicitly reject discarded results: `void requireAdminAction(...)` or bare `await requireAdminAction(...)`
    if (ts.isVoidExpression(parent) || ts.isExpressionStatement(parent)) {
      return false
    }

    // Case 1: Assigned to a variable: `const guard = await requireAdminAction(...)`
    if (ts.isVariableDeclaration(parent) && parent.initializer === curr) {
      if (ts.isIdentifier(parent.name)) {
        return enclosingBlockEnforcesGuard(parent, parent.name.text, null)
      }
      if (ts.isObjectBindingPattern(parent.name)) {
        for (const elem of parent.name.elements) {
          const propKey = elem.propertyName ? getPropertyKeyName(elem.propertyName) : (ts.isIdentifier(elem.name) ? elem.name.text : null)
          if (propKey === 'ok' && ts.isIdentifier(elem.name)) {
            return enclosingBlockEnforcesGuard(parent, null, elem.name.text)
          }
        }
      }
      return false
    }

    // Case 2: Inline check: `if (!(await requireAdminAction(...)).ok) return ...`
    let p = parent
    while (p && !ts.isIfStatement(p) && !ts.isStatement(p) && !ts.isFunctionLike(p)) {
      p = p.parent
    }
    if (p && ts.isIfStatement(p)) {
      if (
        subtreeHasReturnOrThrow(p.thenStatement) ||
        (p.elseStatement && subtreeHasReturnOrThrow(p.elseStatement))
      ) {
        return true
      }
    }

    return false
  }

  function visit(n) {
    if (found) return
    if (ts.isCallExpression(n)) {
      const name = getCalleeIdentifier(n.expression)
      if (name && isGuardCallEnforced(n, name)) {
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

function getPropertyKeyName(propName) {
  if (!propName) return null
  if (ts.isIdentifier(propName) || ts.isStringLiteral(propName) || ts.isNoSubstitutionTemplateLiteral(propName)) {
    return propName.text
  }
  return null
}

function isSanitizedHtmlObject(expr) {
  const obj = unwrapExpr(expr)
  if (!obj || !ts.isObjectLiteralExpression(obj)) return false
  let hasValidHtml = false
  for (const prop of obj.properties) {
    if (ts.isSpreadAssignment(prop)) return false
    if (ts.isPropertyAssignment(prop) && getPropertyKeyName(prop.name) === '__html') {
      const init = unwrapExpr(prop.initializer)
      if (init && ts.isCallExpression(init)) {
        const fnName = getCalleeIdentifier(init.expression)
        if (fnName && APPROVED_HTML_SANITIZERS.has(fnName)) {
          hasValidHtml = true
        }
      }
    }
  }
  return hasValidHtml
}

function isForbiddenStateSpecifier(spec) {
  return FORBIDDEN_STATE_IMPORT_PREFIXES.some(
    (prefix) => spec === prefix || spec.startsWith(prefix)
  )
}

function isBrowserRelativeOrWindowLocationFetchArg(arg) {
  const unwrapped = unwrapExpr(arg)
  if (!unwrapped) return false
  if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
    return unwrapped.text.startsWith('/')
  }
  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.head.text.startsWith('/')
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    const text = unwrapped.getText()
    if (text === 'window.location.href' || text.startsWith('window.location.')) {
      return true
    }
  }
  return false
}

function getRequiredAdminMethodsForPath(normalizedPath) {
  const isAdminRoute =
    /(?:^|\/)app\/api\/admin\/.+\/route\.ts$/.test(normalizedPath) ||
    /(?:^|\/)app\/api\/admin\/route\.ts$/.test(normalizedPath)

  const isAdminAnalyticsRoute =
    /(?:^|\/)app\/api\/analytics\/.+\/route\.ts$/.test(normalizedPath) &&
    !/(?:^|\/)app\/api\/analytics\/performance\/collect\/route\.ts$/.test(normalizedPath)

  const isProtectedNonAdminRoute =
    /(?:^|\/)app\/api\/glossary\/analytics\/route\.ts$/.test(normalizedPath) ||
    /(?:^|\/)app\/api\/glossary\/generate\/route\.ts$/.test(normalizedPath) ||
    /(?:^|\/)app\/api\/auth\/debug\/route\.ts$/.test(normalizedPath)

  if (isAdminRoute || isAdminAnalyticsRoute || isProtectedNonAdminRoute) {
    return HTTP_METHODS_REQUIRING_ADMIN_AUTH
  }

  if (/(?:^|\/)app\/api\/emergency\/audit\/route\.ts$/.test(normalizedPath)) {
    return new Set(['GET'])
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

  const requiredAdminMethods = getRequiredAdminMethodsForPath(normalizedPath)
  const isStateFile = /(?:^|\/)lib\/state\/.+\.ts$/.test(normalizedPath)
  const isApiRoute = /(?:^|\/)app\/api\/.+\/route\.ts$/.test(normalizedPath) || /(?:^|\/)app\/api\/route\.ts$/.test(normalizedPath)
  const isServerLibFile =
    /(?:^|\/)lib\/.+\.tsx?$/.test(normalizedPath) &&
    !/(?:^|\/)lib\/primitives\/http-safe\.ts$/.test(normalizedPath) &&
    !hasUseClientDirective(sf)
  const isAdminSsrPage =
    /(?:^|\/)app\/admin\/(?:.+\/)?page\.tsx$/.test(normalizedPath) &&
    !hasUseClientDirective(sf)

  const topLevelBindings =
    requiredAdminMethods || isAdminSsrPage ? collectTopLevelBindings(sf) : new Map()
  const constStrings = collectConstStringBindings(sf)

  // Collect request-like parameter identifiers inside API routes for raw .json()/.formData()/.text() ratchet
  const requestParamNames = new Set(['request', 'req'])
  if (isApiRoute) {
    function collectRequestParams(n) {
      if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.type) {
        const typeText = n.type.getText(sf).trim()
        if (typeText === 'NextRequest' || typeText === 'Request') {
          requestParamNames.add(n.name.text)
        }
      }
      ts.forEachChild(n, collectRequestParams)
    }
    collectRequestParams(sf)
  }

  let adminPageHasGuard = false

  function visit(node) {
    // 1. Forbid eval(...), new Function(...), Function(...), aliased globalThis.eval / window['eval'],
    //    and .constructor.constructor / x.constructor(...) code execution gadgets.
    if (ts.isCallExpression(node)) {
      const callee = getCalleeIdentifier(node.expression)
      if (callee === 'eval' || callee === 'Function') {
        violations.push(
          `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} calls forbidden ${callee}()`
        )
      }

      // Dynamic import() in Layer-0 lib/state/**
      if (isStateFile && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const firstArg = node.arguments[0]
        const spec = firstArg ? resolveStaticString(firstArg, constStrings) : null
        if (spec === null || isForbiddenStateSpecifier(spec)) {
          violations.push(
            `[layer0-state-purity] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} uses forbidden dynamic import(${spec ? `'${spec}'` : '<dynamic>'}) in Layer-0`
          )
        }
      }

      // require() in Layer-0 lib/state/**
      if (isStateFile && callee === 'require') {
        const firstArg = node.arguments[0]
        const spec = firstArg ? resolveStaticString(firstArg, constStrings) : null
        if (spec === null || isForbiddenStateSpecifier(spec)) {
          violations.push(
            `[layer0-state-purity] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} calls forbidden require(${spec ? `'${spec}'` : '<dynamic>'}) in Layer-0`
          )
        }
      }

      // Check headers.set('Access-Control-Allow-Origin', '*') including const aliases
      if (
        ts.isPropertyAccessExpression(node.expression) &&
        (node.expression.name.text === 'set' || node.expression.name.text === 'append') &&
        node.arguments.length >= 2 &&
        isStaticStringEqual(node.arguments[0], 'Access-Control-Allow-Origin', constStrings, true) &&
        isStaticStringEqual(node.arguments[1], '*', constStrings)
      ) {
        violations.push(
          `[no-wildcard-cors] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} sets Access-Control-Allow-Origin to '*'`
        )
      }

      // Raw server-side fetch() ratchet in app/api/** and server-only lib/**
      if (isApiRoute || isServerLibFile) {
        const unwrappedCallee = unwrapExpr(node.expression)
        const isRawFetch =
          (ts.isIdentifier(unwrappedCallee) && unwrappedCallee.text === 'fetch') ||
          ((ts.isPropertyAccessExpression(unwrappedCallee) || ts.isElementAccessExpression(unwrappedCallee)) &&
            getMemberAccessName(unwrappedCallee) === 'fetch' &&
            ts.isIdentifier(unwrapExpr(unwrappedCallee.expression)) &&
            ['globalThis', 'global', 'window', 'self'].includes(unwrapExpr(unwrappedCallee.expression).text))

        if (isRawFetch) {
          const allowRelativeClientLib =
            isServerLibFile &&
            !isApiRoute &&
            node.arguments.length >= 1 &&
            isBrowserRelativeOrWindowLocationFetchArg(node.arguments[0])
          if (!allowRelativeClientLib) {
            violations.push(
              `[no-raw-server-fetch] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} calls raw fetch(); server-side outbound HTTP must use safeFetch() from '@/lib/primitives/http-safe'`
            )
          }
        }
      }

      // Raw request.json() / request.formData() / request.text() ratchet in app/api/**
      if (isApiRoute) {
        const unwrappedCallee = unwrapExpr(node.expression)
        if (ts.isPropertyAccessExpression(unwrappedCallee) || ts.isElementAccessExpression(unwrappedCallee)) {
          const methodName = getMemberAccessName(unwrappedCallee)
          const targetObj = unwrapExpr(unwrappedCallee.expression)
          if (
            (methodName === 'json' || methodName === 'formData' || methodName === 'text') &&
            ts.isIdentifier(targetObj) &&
            requestParamNames.has(targetObj.text)
          ) {
            violations.push(
              `[no-raw-request-body-parse] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} calls raw ${targetObj.text}.${methodName}(); use readBoundedJson / readBoundedFormData / readBoundedText`
            )
          }
        }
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

    // Aliased / property-accessed eval or Function (e.g., `const ev = globalThis.eval`, `globalThis['eval']`, `const F = Function`)
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const memberName = getMemberAccessName(node)
      if (memberName === 'eval' || memberName === 'Function') {
        // Avoid duplicate if parent is CallExpression/NewExpression already flagged above
        const parentIsDirectCall =
          (ts.isCallExpression(node.parent) || ts.isNewExpression(node.parent)) &&
          node.parent.expression === node
        if (!parentIsDirectCall) {
          violations.push(
            `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} references forbidden ${memberName} property`
          )
        }
      }

      // Catch .constructor.constructor / ['constructor']['constructor'] and x.constructor(...)
      if (memberName === 'constructor') {
        const parent = node.parent
        const chainedConstructor =
          parent &&
          (ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) &&
          parent.expression === node &&
          getMemberAccessName(parent) === 'constructor'
        const invokedConstructor =
          parent &&
          (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
          parent.expression === node
        if (chainedConstructor || invokedConstructor) {
          violations.push(
            `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} uses forbidden Function constructor gadget`
          )
        }
      }
    }

    // Bare identifier reference to `eval` or `Function` in value position (e.g. `const ev = eval;`)
    if (
      ts.isIdentifier(node) &&
      (node.text === 'eval' || node.text === 'Function') &&
      !isInTypePosition(node)
    ) {
      const parent = node.parent
      const isDirectCall =
        parent &&
        (ts.isCallExpression(parent) || ts.isNewExpression(parent)) &&
        parent.expression === node
      const isPropertyKey =
        parent &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isPropertyDeclaration(parent) && parent.name === node) ||
          (ts.isPropertySignature(parent) && parent.name === node) ||
          (ts.isImportSpecifier(parent)) ||
          (ts.isExportSpecifier(parent)))
      if (!isDirectCall && !isPropertyKey) {
        violations.push(
          `[no-eval-or-new-function] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} references forbidden identifier '${node.text}'`
        )
      }
    }

    // 2. Forbid wildcard Access-Control-Allow-Origin: '*' in object literals and element assignments
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyKeyName(node.name)
      if (
        key &&
        key.toLowerCase() === 'access-control-allow-origin' &&
        isStaticStringEqual(node.initializer, '*', constStrings)
      ) {
        violations.push(
          `[no-wildcard-cors] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} sets Access-Control-Allow-Origin to '*'`
        )
      }

      // 3b. Enforce strict sanitization on ObjectLiteralExpression dangerouslySetInnerHTML
      //     (catches JSX spread `<div {...p} />` and `React.createElement('div', { dangerouslySetInnerHTML: ... })`)
      if (key === 'dangerouslySetInnerHTML') {
        if (!isSanitizedHtmlObject(node.initializer)) {
          violations.push(
            `[no-unsanitized-dangerous-html] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} dangerouslySetInnerHTML object property must wrap __html directly in an approved sanitizer (${[...APPROVED_HTML_SANITIZERS].join(', ')})`
          )
        }
      }
    }

    if (
      ts.isShorthandPropertyAssignment(node) &&
      node.name.text === 'dangerouslySetInnerHTML'
    ) {
      violations.push(
        `[no-unsanitized-dangerous-html] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} shorthand dangerouslySetInnerHTML property must wrap __html directly in an approved sanitizer`
      )
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isElementAccessExpression(node.left) &&
      node.left.argumentExpression &&
      isStaticStringEqual(node.left.argumentExpression, 'Access-Control-Allow-Origin', constStrings, true) &&
      isStaticStringEqual(node.right, '*', constStrings)
    ) {
      violations.push(
        `[no-wildcard-cors] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} assigns Access-Control-Allow-Origin to '*'`
      )
    }

    // 3a. Enforce strict sanitization on every JSX dangerouslySetInnerHTML attribute
    if (
      ts.isJsxAttribute(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === 'dangerouslySetInnerHTML'
    ) {
      const ok = Boolean(
        node.initializer &&
          ts.isJsxExpression(node.initializer) &&
          node.initializer.expression &&
          isSanitizedHtmlObject(node.initializer.expression)
      )
      if (!ok) {
        violations.push(
          `[no-unsanitized-dangerous-html] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} dangerouslySetInnerHTML must wrap __html directly in an approved sanitizer (${[...APPROVED_HTML_SANITIZERS].join(', ')})`
        )
      }
    }

    // 4. Layer-0 purity ratchet for lib/state/** (imports AND re-exports)
    if (isStateFile && (ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const spec = node.moduleSpecifier.text
        if (isForbiddenStateSpecifier(spec)) {
          const kind = ts.isExportDeclaration(node) ? 're-exports' : 'imports'
          violations.push(
            `[layer0-state-purity] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} ${kind} forbidden non-Layer-0 module '${spec}'`
          )
        }
      }
    }

    // 5. Every exported HTTP handler in protected API routes must invoke & check a canonical admin auth guard
    if (requiredAdminMethods) {
      if (
        ts.isFunctionDeclaration(node) &&
        hasExportModifier(node) &&
        node.name &&
        requiredAdminMethods.has(node.name.text)
      ) {
        if (!hasCheckedAdminGuard(node, topLevelBindings)) {
          violations.push(
            `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} exported ${node.name.text} handler does not invoke and check a canonical admin auth guard`
          )
        }
      } else if (ts.isVariableStatement(node) && hasExportModifier(node)) {
        for (const decl of node.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            requiredAdminMethods.has(decl.name.text)
          ) {
            if (
              !decl.initializer ||
              !hasCheckedAdminGuard(decl.initializer, topLevelBindings)
            ) {
              violations.push(
                `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, decl.getStart(sf))} exported ${decl.name.text} handler does not invoke and check a canonical admin auth guard`
              )
            }
          }
        }
      } else if (ts.isExportDeclaration(node)) {
        if (node.exportClause && ts.isNamedExports(node.exportClause)) {
          for (const spec of node.exportClause.elements) {
            const exportedName = spec.name.text
            const localName = (spec.propertyName ?? spec.name).text
            if (requiredAdminMethods.has(exportedName)) {
              if (node.moduleSpecifier) {
                violations.push(
                  `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, spec.getStart(sf))} re-exported ${exportedName} handler cannot bypass local canonical admin auth guard verification`
                )
              } else {
                const target = topLevelBindings.get(localName)
                if (!target || !hasCheckedAdminGuard(target, topLevelBindings)) {
                  violations.push(
                    `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, spec.getStart(sf))} exported ${exportedName} handler does not invoke and check a canonical admin auth guard`
                  )
                }
              }
            }
          }
        } else if (!node.exportClause && node.moduleSpecifier) {
          violations.push(
            `[admin-route-requires-auth-guard] ${normalizedPath}:${getLineCol(sf, node.getStart(sf))} star re-export is forbidden in protected admin routes`
          )
        }
      }
    }

    // 6. Server-rendered app/admin/**/page.tsx must enforce action-level RBAC via requireAdminPageAction / requireAdminAction
    if (isAdminSsrPage && !adminPageHasGuard) {
      if (
        (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
        hasCheckedAdminGuard(node, topLevelBindings, true)
      ) {
        adminPageHasGuard = true
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sf)

  if (isAdminSsrPage && !adminPageHasGuard) {
    violations.push(
      `[admin-ssr-page-rbac] ${normalizedPath}:1:1 server-rendered admin page does not enforce action-level RBAC via requireAdminPageAction()`
    )
  }

  return violations
}

/**
 * Full explicit state-stack Lean 4 lexer.
 *
 * Properly handles:
 *  - line comments: -- ...
 *  - arbitrarily nested block comments: /- ... /- ... -/ ... -/
 *  - raw strings: r#*"..."#* (never interpolated)
 *  - string interpolation macros: <ident>! [whitespace/comments] "... {expr} ..."
 *    (explicit state stack emitting tokens for {expr} with arbitrarily nested braces/strings/comments)
 *  - standard double-quoted strings: "..." (with escape handling)
 *  - character literals: 'a', '\n', '\'', '\x41', '\u0041', '\u{1F600}', and astral Unicode '😀'
 *    (distinct from prime suffixes like x')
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

  function isHexDigit(ch) {
    return (
      (ch >= '0' && ch <= '9') ||
      (ch >= 'a' && ch <= 'f') ||
      (ch >= 'A' && ch <= 'F')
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

  /**
   * Peek forward past whitespace, `--` line comments, and arbitrarily nested
   * `/- ... -/` block comments. Returns the index after trivia, or -1 if an
   * unclosed block comment is encountered (leaving the main loop to report it).
   */
  function peekSkipLeanTrivia(startIdx) {
    let j = startIdx
    while (j < n) {
      const c = sourceText[j]
      const cNext = sourceText[j + 1]
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        j += 1
        continue
      }
      if (c === '-' && cNext === '-') {
        j += 2
        while (j < n && sourceText[j] !== '\n') {
          j += 1
        }
        continue
      }
      if (c === '/' && cNext === '-') {
        j += 2
        let depth = 1
        while (j < n && depth > 0) {
          if (sourceText[j] === '/' && sourceText[j + 1] === '-') {
            depth += 1
            j += 2
          } else if (sourceText[j] === '-' && sourceText[j + 1] === '/') {
            depth -= 1
            j += 2
          } else {
            j += 1
          }
        }
        if (depth > 0) {
          return -1
        }
        continue
      }
      break
    }
    return j
  }

  /**
   * Match a valid Lean 4 character literal starting at index `i` (where `sourceText[i] === '\''`).
   * Returns total UTF-16 length of the char literal (including both quotes), or 0 if not a char literal.
   */
  function matchCharLiteralLength() {
    if (i + 1 >= n) return 0
    const nextCh = sourceText[i + 1]
    if (nextCh === '\\') {
      if (i + 2 >= n) return 0
      const esc = sourceText[i + 2]
      if (esc === 'x') {
        // \xHH
        if (i + 5 < n && isHexDigit(sourceText[i + 3]) && isHexDigit(sourceText[i + 4]) && sourceText[i + 5] === '\'') {
          return 6
        }
        return 0
      }
      if (esc === 'u') {
        if (i + 3 < n && sourceText[i + 3] === '{') {
          // \u{H...}
          let j = i + 4
          while (j < n && isHexDigit(sourceText[j]) && j - (i + 4) < 8) {
            j += 1
          }
          if (j > i + 4 && j + 1 < n && sourceText[j] === '}' && sourceText[j + 1] === '\'') {
            return j + 2 - i
          }
          return 0
        }
        // \uHHHH
        if (
          i + 7 < n &&
          isHexDigit(sourceText[i + 3]) &&
          isHexDigit(sourceText[i + 4]) &&
          isHexDigit(sourceText[i + 5]) &&
          isHexDigit(sourceText[i + 6]) &&
          sourceText[i + 7] === '\''
        ) {
          return 8
        }
        return 0
      }
      // Single-character escape (e.g., '\'', '\"', '\\', '\n', '\t', '\r', '\0')
      if (esc !== '\n') {
        const escCp = sourceText.codePointAt(i + 2)
        const escLen = escCp !== undefined && escCp > 0xffff ? 2 : 1
        if (i + 2 + escLen < n && sourceText[i + 2 + escLen] === '\'') {
          return 2 + escLen + 1
        }
      }
      return 0
    }

    // Unescaped single Unicode scalar value (including astral surrogate pairs like '😀')
    if (nextCh !== '\'' && nextCh !== '\n') {
      const cp = sourceText.codePointAt(i + 1)
      if (cp !== undefined) {
        const charLen = cp > 0xffff ? 2 : 1
        if (i + 1 + charLen < n && sourceText[i + 1 + charLen] === '\'') {
          return 1 + charLen + 1
        }
      }
    }
    return 0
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

    // Character literal: 'a', '\n', '\'', '\x41', '\u0041', '\u{1F600}', '😀'
    if (ch === '\'') {
      const charLitLen = matchCharLiteralLength()
      if (charLitLen > 0) {
        advance(charLitLen)
        continue
      }
      advance()
      continue
    }

    // Identifier or string interpolation macro (<ident>! [whitespace/comments] "...")
    if (isIdentStart(ch)) {
      const startLine = line
      const startCol = col
      const startIdx = i
      advance()
      while (i < n && isIdentCont(sourceText[i])) {
        advance()
      }
      const ident = sourceText.slice(startIdx, i)

      // String interpolation macro: ident! [trivia] "..." (e.g. s!"...", s! "...", s! /- c -/ "...")
      if (ident.endsWith('!')) {
        const afterTrivia = peekSkipLeanTrivia(i)
        if (afterTrivia >= 0 && afterTrivia < n && sourceText[afterTrivia] === '"') {
          advance(afterTrivia - i)
          const strLine = line
          const strCol = col
          advance() // consume '"'
          stack.push({ kind: 'interp_string', startLine: strLine, startCol: strCol })
          continue
        }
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

export function auditCiElanPinning() {
  const violations = []
  const ciPath = path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml')
  if (!fs.existsSync(ciPath)) {
    violations.push('[ci-elan-pinning] Missing .github/workflows/ci.yml')
    return violations
  }
  const content = fs.readFileSync(ciPath, 'utf8')
  if (/curl[^|\n]*elan[^|\n]*\|\s*(?:ba)?sh/i.test(content)) {
    violations.push(
      '[ci-elan-pinning] .github/workflows/ci.yml must not pipe unpinned elan installer script into sh'
    )
  }
  if (!content.includes(EXPECTED_ELAN_VERSION) || !content.includes(EXPECTED_ELAN_SHA256)) {
    violations.push(
      `[ci-elan-pinning] .github/workflows/ci.yml must pin elan ${EXPECTED_ELAN_VERSION} with SHA256 ${EXPECTED_ELAN_SHA256}`
    )
  }
  if (!content.includes('sha256sum')) {
    violations.push(
      '[ci-elan-pinning] .github/workflows/ci.yml must verify elan archive with sha256sum -c'
    )
  }
  return violations
}

export function auditLeanAxiomAuditIntegrity() {
  const violations = []
  const auditPath = path.join(REPO_ROOT, 'formal', 'lean', 'AxiomAudit.lean')
  if (!fs.existsSync(auditPath)) {
    violations.push('[lean-axiom-audit] Missing formal/lean/AxiomAudit.lean')
    return violations
  }
  const content = fs.readFileSync(auditPath, 'utf8')
  const requiredMarkers = [
    'getModuleIdxFor?',
    'env.header.moduleNames',
    'reprStr val.safety',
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

function auditAdminClientPageLayouts() {
  const violations = []
  const adminRoot = path.join(REPO_ROOT, 'app', 'admin')
  if (!fs.existsSync(adminRoot)) return violations
  const pages = walkFiles(adminRoot, ['page.tsx'])
  for (const pageFile of pages) {
    const src = fs.readFileSync(pageFile, 'utf8')
    const rel = path.relative(REPO_ROOT, pageFile).replace(/\\/g, '/')
    const sf = ts.createSourceFile(rel, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    if (!hasUseClientDirective(sf)) continue

    // Client-component admin page must have a server layout.tsx in its own or an ancestor subtree under app/admin/*
    let dir = path.dirname(pageFile)
    let protectedByLayout = false
    while (dir !== adminRoot && dir.startsWith(adminRoot)) {
      const candidate = path.join(dir, 'layout.tsx')
      if (fs.existsSync(candidate)) {
        const layoutSrc = fs.readFileSync(candidate, 'utf8')
        const layoutRel = path.relative(REPO_ROOT, candidate).replace(/\\/g, '/')
        const layoutSf = ts.createSourceFile(layoutRel, layoutSrc, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
        if (!hasUseClientDirective(layoutSf) && hasCheckedAdminGuard(layoutSf, collectTopLevelBindings(layoutSf), true)) {
          protectedByLayout = true
          break
        }
      }
      dir = path.dirname(dir)
    }

    if (!protectedByLayout) {
      violations.push(
        `[admin-ssr-page-rbac] ${rel} is a 'use client' admin page without an action-scoped server layout.tsx calling requireAdminPageAction()`
      )
    }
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

  // Verify client admin pages have server action-scoped layouts
  violations.push(...auditAdminClientPageLayouts())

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

  // 4. TLA+ pinning, CI elan pinning, AxiomAudit integrity & Lean generated table sync
  violations.push(...auditTlaPinning())
  violations.push(...auditCiElanPinning())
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
      `${stats.leanFileCount} Lean files, TLA+/elan SHA256 pins & Lean table sync verified with 0 violations.`
  )
}
