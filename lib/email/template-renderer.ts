import {
  escapeHtmlText,
  safeOwnGet,
  sanitizeHtmlSafe,
} from '@/lib/primitives/sanitize'

interface EmailTemplate {
  subject: string
  body_html: string
  body_text?: string | null
  variables?: unknown
}

interface RenderedEmail {
  subject: string
  body_html: string
  body_text: string
}

/**
 * Prototype-safe variable substitution.
 * When `escapeForHtml` is true, variable values are HTML-escaped before insertion.
 */
function replaceVariables(
  template: string,
  variables: Record<string, unknown>,
  escapeForHtml: boolean
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key: string) => {
    const value = safeOwnGet(variables, key)
    if (value === undefined) {
      return match
    }
    if (value === null) {
      return ''
    }
    const str = String(value)
    return escapeForHtml ? escapeHtmlText(str) : str
  })
}

export function renderEmailTemplate(
  template: EmailTemplate,
  variables: Record<string, unknown> = {}
): RenderedEmail {
  const subject = replaceVariables(template.subject, variables, false)
    .replace(/[\r\n]/g, ' ')
    .trim()

  const interpolatedHtml = replaceVariables(template.body_html, variables, true)
  const body_html = sanitizeHtmlSafe(interpolatedHtml, 'email')

  let body_text = ''
  if (template.body_text) {
    body_text = replaceVariables(template.body_text, variables, false)
  } else {
    body_text = sanitizeHtmlSafe(
      body_html
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/p>/gi, '\n\n')
        .replace(/<\/h[1-6]>/gi, '\n\n')
        .replace(/<li>/gi, '- ')
        .replace(/<\/li>/gi, '\n'),
      'strict'
    )
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  }

  return {
    subject,
    body_html,
    body_text,
  }
}

export function extractVariables(template: string): string[] {
  const matches = template.match(/\{\{(\w+)\}\}/g) || []
  const variables = matches.map((match) => match.replace(/\{\{|\}\}/g, ''))
  return [...new Set(variables)]
}

export function validateVariables(
  template: EmailTemplate,
  providedVariables: Record<string, unknown>
): { valid: boolean; missing: string[] } {
  const defs = Array.isArray(template.variables) ? template.variables : []
  const requiredVariables = defs
    .filter((v: any) => v && v.required && typeof v.name === 'string')
    .map((v: any) => v.name as string)

  const missing = requiredVariables.filter((name) => {
    const val = safeOwnGet(providedVariables, name)
    return val === undefined || val === null
  })

  return {
    valid: missing.length === 0,
    missing,
  }
}
