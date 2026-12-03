/**
 * Hardened MDX AST Sanitization & Safe Serialization Primitive (fixes C-1):
 * - Eliminates SSR RCE / arbitrary JS evaluation in next-mdx-remote@5.0.0 by stripping ALL
 *   mdxjsEsm (import/export), mdxFlowExpression, mdxTextExpression, mdxJsxExpressionAttribute
 *   (JSX spread), and any non-pure-literal mdxJsxAttributeValueExpression nodes across BOTH
 *   remark (MDAST) and rehype (HAST) passes.
 * - Blocks dangerous HTML/JSX tags (script, iframe, svg, object, embed, style, form, etc.),
 *   member-expression tags (<window.eval />), event handlers (on*), and dangerouslySetInnerHTML.
 * - Enforces validateSafeLinkUrl / validateSafeImageUrl / validateSafeEmbedUrl on Markdown
 *   links/images and JSX attributes at AST level before compilation.
 * - Provides sanitizeMdxArticleContent() for write/autosave endpoints so legitimate uppercase
 *   dental MDX components (<VideoEmbed>, <CostTable>, <Alert>) survive while JS expressions,
 *   javascript: links, and unsafe tags are stripped before persistence.
 */

import { serialize } from 'next-mdx-remote/serialize'
import type { MDXRemoteSerializeResult } from 'next-mdx-remote'
import remarkGfm from 'remark-gfm'
import remarkParse from 'remark-parse'
import remarkMdx from 'remark-mdx'
import { unified } from 'unified'
import matter from 'gray-matter'
import {
  validateSafeEmbedUrl,
  validateSafeImageUrl,
  validateSafeLinkUrl,
} from '@/lib/primitives/sanitize'

export const FORBIDDEN_MDX_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'svg',
  'math',
  'form',
  'input',
  'textarea',
  'select',
  'button',
  'link',
  'meta',
  'base',
  'noscript',
  'template',
  'frame',
  'frameset',
  'applet',
  'portal',
  'constructor',
  'prototype',
  '__proto__',
  'eval',
  'function',
])

export const FORBIDDEN_MDX_ATTRS = new Set([
  'dangerouslysetinnerhtml',
  'srcdoc',
  'formaction',
  'style',
  '__proto__',
  'constructor',
  'prototype',
  'xlink:href',
  'xmlns',
  'is',
])

const FORBIDDEN_OBJ_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const VALID_JSX_TAG_RE = /^[a-zA-Z][a-zA-Z0-9-]*$/

interface EstreeNode {
  type?: string
  body?: EstreeNode[]
  expression?: EstreeNode
  value?: unknown
  regex?: unknown
  operator?: string
  argument?: EstreeNode
  elements?: Array<EstreeNode | null>
  properties?: EstreeNode[]
  computed?: boolean
  method?: boolean
  shorthand?: boolean
  kind?: string
  key?: EstreeNode & { name?: string }
}

/**
 * Closed-world pure static JSON-data ESTree verifier.
 * Permits ONLY literals (string/number/boolean/null, no RegExp), numeric +/- unary literals,
 * arrays of pure static values, and plain non-computed objects with safe keys.
 * Rejects ALL identifiers, calls, member accesses, functions, templates, operators, and spreads.
 */
export function isPureStaticEstreeExpression(
  node: EstreeNode | null | undefined,
  depth = 0,
  budget = { remaining: 500 }
): boolean {
  if (!node || typeof node !== 'object') return false
  if (depth > 16 || budget.remaining <= 0) return false
  budget.remaining -= 1

  switch (node.type) {
    case 'Literal': {
      if (node.regex !== undefined) return false
      const v = node.value
      return (
        v === null ||
        typeof v === 'string' ||
        typeof v === 'number' ||
        typeof v === 'boolean'
      )
    }
    case 'UnaryExpression': {
      return (
        (node.operator === '-' || node.operator === '+') &&
        node.argument?.type === 'Literal' &&
        typeof node.argument.value === 'number'
      )
    }
    case 'ArrayExpression': {
      if (!Array.isArray(node.elements)) return false
      for (const el of node.elements) {
        if (!el || el.type === 'SpreadElement') return false
        if (!isPureStaticEstreeExpression(el, depth + 1, budget)) return false
      }
      return true
    }
    case 'ObjectExpression': {
      if (!Array.isArray(node.properties)) return false
      for (const prop of node.properties) {
        if (
          !prop ||
          prop.type !== 'Property' ||
          prop.computed === true ||
          prop.method === true ||
          prop.shorthand === true ||
          prop.kind !== 'init'
        ) {
          return false
        }
        const key = prop.key
        if (!key) return false
        let keyName: string | null = null
        if (key.type === 'Identifier' && typeof key.name === 'string') {
          keyName = key.name
        } else if (key.type === 'Literal' && typeof key.value === 'string') {
          keyName = key.value
        } else {
          return false
        }
        if (FORBIDDEN_OBJ_KEYS.has(keyName)) return false
        if (!isPureStaticEstreeExpression(prop.value as EstreeNode, depth + 1, budget)) {
          return false
        }
      }
      return true
    }
    default:
      return false
  }
}

export function isPureStaticEstreeProgram(estree: EstreeNode | null | undefined): boolean {
  if (!estree || estree.type !== 'Program' || !Array.isArray(estree.body)) {
    return false
  }
  if (estree.body.length !== 1) return false
  const stmt = estree.body[0]
  if (!stmt || stmt.type !== 'ExpressionStatement') return false
  return isPureStaticEstreeExpression(stmt.expression)
}

function extractStaticStringFromAttr(attr: any): string | null {
  if (typeof attr?.value === 'string') {
    return attr.value
  }
  if (attr?.value && attr.value.type === 'mdxJsxAttributeValueExpression') {
    const estree = attr.value.data?.estree
    if (isPureStaticEstreeProgram(estree)) {
      const expr = estree.body[0].expression
      if (expr?.type === 'Literal' && typeof expr.value === 'string') {
        return expr.value
      }
    }
  }
  return null
}

function isSafeMdxAttribute(tagName: string | null | undefined, attr: any): boolean {
  if (!attr || typeof attr !== 'object') return false
  // Always reject JSX spread attributes: <Comp {...expr} />
  if (attr.type === 'mdxJsxExpressionAttribute') return false
  if (attr.type !== 'mdxJsxAttribute') return false

  const rawName = typeof attr.name === 'string' ? attr.name : ''
  const lowerName = rawName.toLowerCase()
  if (!rawName || lowerName.startsWith('on') || FORBIDDEN_MDX_ATTRS.has(lowerName)) {
    return false
  }

  // Validate expression values strictly against the pure-static JSON AST grammar
  if (attr.value && typeof attr.value === 'object') {
    if (attr.value.type !== 'mdxJsxAttributeValueExpression') {
      return false
    }
    if (!isPureStaticEstreeProgram(attr.value.data?.estree)) {
      return false
    }
  }

  // Enforce URL validation on URL-bearing attributes
  if (lowerName === 'href' || lowerName === 'meetinglink' || lowerName === 'to') {
    const urlStr = extractStaticStringFromAttr(attr)
    if (urlStr === null || !validateSafeLinkUrl(urlStr)) {
      return false
    }
  } else if (
    lowerName === 'src' ||
    lowerName === 'before' ||
    lowerName === 'after' ||
    lowerName === 'featuredimage'
  ) {
    const imgStr = extractStaticStringFromAttr(attr)
    if (imgStr === null || !validateSafeImageUrl(imgStr)) {
      return false
    }
  } else if (lowerName === 'url') {
    const urlStr = extractStaticStringFromAttr(attr)
    if (tagName === 'VideoEmbed') {
      if (urlStr === null || !validateSafeEmbedUrl(urlStr)) {
        return false
      }
    } else if (urlStr === null || !validateSafeLinkUrl(urlStr)) {
      return false
    }
  }

  return true
}

function isAllowedMdxJsxTagName(name: string | null | undefined): boolean {
  // Fragment (<>...</>) has name === null
  if (name === null || name === undefined) return true
  if (typeof name !== 'string' || !VALID_JSX_TAG_RE.test(name)) return false
  return !FORBIDDEN_MDX_TAGS.has(name.toLowerCase())
}

function sanitizeMdastNode(node: any): any[] {
  if (!node || typeof node !== 'object') return []

  // Strip ALL JS expressions, ESM import/export, and raw HTML nodes
  if (
    node.type === 'mdxjsEsm' ||
    node.type === 'mdxFlowExpression' ||
    node.type === 'mdxTextExpression' ||
    node.type === 'html'
  ) {
    return []
  }

  if (node.type === 'definition') {
    if (!validateSafeLinkUrl(node.url)) {
      return []
    }
    return [node]
  }

  if (node.type === 'image') {
    if (!validateSafeImageUrl(node.url)) {
      return []
    }
    return [node]
  }

  if (node.type === 'link') {
    const sanitizedChildren = sanitizeChildren(node.children)
    const safeUrl = validateSafeLinkUrl(node.url)
    if (!safeUrl) {
      // Unwrap unsafe link to harmless plain children (no <a href="javascript:...">)
      return sanitizedChildren
    }
    node.url = safeUrl
    node.children = sanitizedChildren
    return [node]
  }

  if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
    if (!isAllowedMdxJsxTagName(node.name)) {
      return []
    }
    if (Array.isArray(node.attributes)) {
      node.attributes = node.attributes.filter((attr: any) => isSafeMdxAttribute(node.name, attr))
    }
    if (Array.isArray(node.children)) {
      node.children = sanitizeChildren(node.children)
    }
    return [node]
  }

  if (Array.isArray(node.children)) {
    node.children = sanitizeChildren(node.children)
  }

  return [node]
}

function sanitizeChildren(children: any[] | undefined): any[] {
  if (!Array.isArray(children)) return []
  const out: any[] = []
  for (const child of children) {
    out.push(...sanitizeMdastNode(child))
  }
  return out
}

/**
 * Remark plugin: strips all MDX JS expressions, ESM imports/exports, raw HTML,
 * forbidden tags, event handlers, spread attributes, and unsafe URLs before compilation.
 */
export function remarkSafeMdx() {
  return (tree: any) => {
    if (tree && Array.isArray(tree.children)) {
      tree.children = sanitizeChildren(tree.children)
    }
  }
}

function sanitizeHastNode(node: any): any[] {
  if (!node || typeof node !== 'object') return []

  if (
    node.type === 'mdxjsEsm' ||
    node.type === 'mdxFlowExpression' ||
    node.type === 'mdxTextExpression' ||
    node.type === 'raw'
  ) {
    return []
  }

  if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
    if (!isAllowedMdxJsxTagName(node.name)) {
      return []
    }
    if (Array.isArray(node.attributes)) {
      node.attributes = node.attributes.filter((attr: any) => isSafeMdxAttribute(node.name, attr))
    }
    if (Array.isArray(node.children)) {
      node.children = sanitizeHastChildren(node.children)
    }
    return [node]
  }

  if (node.type === 'element') {
    const tag = typeof node.tagName === 'string' ? node.tagName.toLowerCase() : ''
    if (!tag || FORBIDDEN_MDX_TAGS.has(tag)) {
      return []
    }

    if (node.properties && typeof node.properties === 'object') {
      const cleanProps: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(node.properties)) {
        const lower = k.toLowerCase()
        if (lower.startsWith('on') || FORBIDDEN_MDX_ATTRS.has(lower)) {
          continue
        }
        if (tag === 'a' && lower === 'href') {
          const safeHref = typeof v === 'string' ? validateSafeLinkUrl(v) : null
          if (!safeHref) continue
          cleanProps[k] = safeHref
          continue
        }
        if (tag === 'img' && lower === 'src') {
          const safeSrc = typeof v === 'string' ? validateSafeImageUrl(v) : null
          if (!safeSrc) return []
          cleanProps[k] = safeSrc
          continue
        }
        cleanProps[k] = v
      }
      node.properties = cleanProps
    }

    if (Array.isArray(node.children)) {
      node.children = sanitizeHastChildren(node.children)
    }
    return [node]
  }

  if (Array.isArray(node.children)) {
    node.children = sanitizeHastChildren(node.children)
  }

  return [node]
}

function sanitizeHastChildren(children: any[] | undefined): any[] {
  if (!Array.isArray(children)) return []
  const out: any[] = []
  for (const child of children) {
    out.push(...sanitizeHastNode(child))
  }
  return out
}

/**
 * Rehype plugin: second-layer HAST defense guaranteeing no unsafe element,
 * raw HTML, event handler, JS expression, or javascript:/data: URL reaches compilation.
 */
export function rehypeSafeMdx() {
  return (tree: any) => {
    if (tree && Array.isArray(tree.children)) {
      tree.children = sanitizeHastChildren(tree.children)
    }
  }
}

export interface SafeSerializeMdxOptions {
  remarkPlugins?: any[]
  rehypePlugins?: any[]
  development?: boolean
}

/**
 * Single-owner safe MDX serializer wrapping next-mdx-remote/serialize.
 * Always enforces remarkSafeMdx + rehypeSafeMdx so stored/untrusted MDX can NEVER
 * execute arbitrary JavaScript during SSR or client hydration.
 */
export async function safeSerializeMdx(
  rawMdxContent: string,
  options: SafeSerializeMdxOptions = {}
): Promise<MDXRemoteSerializeResult> {
  const userRemark = options.remarkPlugins ?? [remarkGfm]
  const userRehype = options.rehypePlugins ?? []

  return serialize(rawMdxContent, {
    parseFrontmatter: false,
    mdxOptions: {
      remarkPlugins: [remarkSafeMdx, ...userRemark],
      rehypePlugins: [...userRehype, rehypeSafeMdx],
      ...(options.development !== undefined ? { development: options.development } : {}),
    },
  })
}

/**
 * Parses MDX source and strips dangerous spans (JS expressions, ESM import/export,
 * forbidden HTML/JSX tags, JSX spreads, non-pure attribute expressions, event handlers,
 * and unsafe javascript:/data: links) while preserving legitimate Markdown and
 * dental MDX components (<VideoEmbed>, <CostTable>, <Alert>, etc.).
 *
 * Used by article create/update/import/autosave routes so saved articles are clean
 * without corrupting uppercase MDX component tags.
 */
export function sanitizeMdxArticleContent(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) {
    return ''
  }

  // Separate YAML frontmatter if present so we sanitize only the MDX body
  let prefix = ''
  let body = raw
  if (raw.startsWith('---')) {
    try {
      const parsed = matter(raw)
      if (parsed.matter) {
        const endMarkerIdx = raw.indexOf(parsed.content)
        if (endMarkerIdx > 0) {
          prefix = raw.slice(0, endMarkerIdx)
          body = parsed.content
        }
      }
    } catch {
      // Fall through and sanitize full string
    }
  }

  // Try AST-accurate span stripping via remark-parse + remark-mdx + remark-gfm
  try {
    const tree = unified()
      .use(remarkParse)
      .use(remarkMdx)
      .use(remarkGfm)
      .parse(body)

    const removals: Array<{ start: number; end: number; replacement: string }> = []

    const collectUnsafeSpans = (node: any) => {
      if (!node || typeof node !== 'object') return
      const start = node.position?.start?.offset
      const end = node.position?.end?.offset
      const hasRange = typeof start === 'number' && typeof end === 'number' && end >= start

      if (
        node.type === 'mdxjsEsm' ||
        node.type === 'mdxFlowExpression' ||
        node.type === 'mdxTextExpression' ||
        node.type === 'html'
      ) {
        if (hasRange) removals.push({ start, end, replacement: '' })
        return
      }

      if (node.type === 'definition') {
        if (!validateSafeLinkUrl(node.url) && hasRange) {
          removals.push({ start, end, replacement: '' })
        }
        return
      }

      if (node.type === 'image') {
        if (!validateSafeImageUrl(node.url) && hasRange) {
          removals.push({ start, end, replacement: '' })
        }
        return
      }

      if (node.type === 'link') {
        if (!validateSafeLinkUrl(node.url) && hasRange) {
          // Replace unsafe [label](javascript:...) with plain label text
          const label = extractPlainText(node)
          removals.push({ start, end, replacement: label })
          return
        }
      }

      if (node.type === 'mdxJsxFlowElement' || node.type === 'mdxJsxTextElement') {
        if (!isAllowedMdxJsxTagName(node.name)) {
          if (hasRange) removals.push({ start, end, replacement: '' })
          return
        }
        if (Array.isArray(node.attributes)) {
          for (const attr of node.attributes) {
            if (!isSafeMdxAttribute(node.name, attr)) {
              const aStart = attr?.position?.start?.offset
              const aEnd = attr?.position?.end?.offset
              if (typeof aStart === 'number' && typeof aEnd === 'number' && aEnd >= aStart) {
                removals.push({ start: aStart, end: aEnd, replacement: '' })
              } else if (hasRange) {
                removals.push({ start, end, replacement: '' })
                return
              }
            }
          }
        }
      }

      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          collectUnsafeSpans(child)
        }
      }
    }

    collectUnsafeSpans(tree)

    if (removals.length > 0) {
      // Sort descending and deduplicate overlapping spans
      removals.sort((a, b) => b.start - a.start || b.end - a.end)
      const filtered: typeof removals = []
      let minStart = Infinity
      for (const r of removals) {
        if (r.end <= minStart) {
          filtered.push(r)
          minStart = r.start
        }
      }
      let out = body
      for (const r of filtered) {
        out = out.slice(0, r.start) + r.replacement + out.slice(r.end)
      }
      body = out
    }

    return prefix + body
  } catch {
    // Fallback for incomplete / mid-typing drafts (e.g. autosave): strip dangerous tags,
    // event handlers, ESM lines, unsafe markdown links, and raw JS expressions outside code fences.
    const sanitizedFallback = fallbackStripUnsafeMdx(body)
    return prefix + sanitizedFallback
  }
}

function extractPlainText(node: any): string {
  if (!node || typeof node !== 'object') return ''
  if (typeof node.value === 'string') return node.value
  if (Array.isArray(node.children)) {
    return node.children.map(extractPlainText).join('')
  }
  return ''
}

function fallbackStripUnsafeMdx(input: string): string {
  // Split around fenced code blocks so code examples aren't mangled
  const segments = input.split(/(```[\s\S]*?```|~~~[\s\S]*?~~~)/g)
  return segments
    .map((seg, idx) => {
      if (idx % 2 === 1) return seg // Inside fenced code block
      return seg
        .replace(/<\s*(script|style|iframe|object|embed|svg|math|form|noscript|template)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
        .replace(/<\s*(script|style|iframe|object|embed|svg|math|form|link|meta|base|input|button)\b[^>]*\/?>/gi, '')
        .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|\{[^}]*\})/gi, '')
        .replace(/\s+dangerouslySetInnerHTML\s*=\s*\{[\s\S]*?\}/gi, '')
        .replace(/^\s*(?:import|export)\s+[^\n]*$/gm, '')
        .replace(/\[([^\]]*)\]\(\s*(?:javascript|vbscript|data):[^)]*\)/gi, '$1')
        .replace(/\{[^{}]*\}/g, '')
    })
    .join('')
}
