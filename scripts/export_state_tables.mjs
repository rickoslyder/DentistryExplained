#!/usr/bin/env node
/**
 * Bare-Node exporter: directly imports LIVE canonical tables from lib/state/
 * and generates formal/lean/DentistryTables/Generated.lean.
 *
 * Usage:
 *   node scripts/export_state_tables.mjs          # write Generated.lean
 *   node scripts/export_state_tables.mjs --check  # exit 1 if Generated.lean drifted
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { register } from 'node:module'

register(new URL('./ts-loader.mjs', import.meta.url))

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const outputPath = path.join(repoRoot, 'formal', 'lean', 'DentistryTables', 'Generated.lean')

const rbac = await import('../lib/state/rbac.ts')
const workflows = await import('../lib/state/workflows.ts')
const policy = await import('../lib/state/security-policy.ts')

const MIME_CTOR = {
  'image/jpeg': 'imageJpeg',
  'image/png': 'imagePng',
  'image/gif': 'imageGif',
  'image/webp': 'imageWebp',
  'application/pdf': 'applicationPdf',
  'image/svg+xml': 'imageSvg',
  'text/html': 'textHtml',
  'application/javascript': 'applicationJavascript',
  'application/octet-stream': 'applicationOctetStream',
}

const SCHEME_CTOR = {
  'https:': 'https',
  'http:': 'http',
  'mailto:': 'mailto',
  'javascript:': 'javascript',
  'vbscript:': 'vbscript',
  'data:': 'data',
  'file:': 'file',
  'blob:': 'blob',
  'ftp:': 'ftp',
}

function toCamelCase(screaming) {
  return screaming
    .toLowerCase()
    .split('_')
    .map((part, idx) => (idx === 0 ? part : part[0].toUpperCase() + part.slice(1)))
    .join('')
}

function renderLean() {
  const lines = []
  const push = (...s) => lines.push(...s)

  push(
    '/-!',
    '  AUTO-GENERATED FROM LIVE PRODUCTION TABLES IN `lib/state/` BY `scripts/export_state_tables.mjs`.',
    '  DO NOT EDIT BY HAND — run `node scripts/export_state_tables.mjs` to regenerate.',
    '-/',
    '',
    'namespace DentistryTables',
    ''
  )

  // 1. CanonicalRole
  push('inductive CanonicalRole where')
  for (const r of rbac.CANONICAL_ROLES) push(`  | ${r}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allCanonicalRoles : List CanonicalRole := [${rbac.CANONICAL_ROLES.map((r) => `.${r}`).join(', ')}]`, '')

  push('def roleRank : CanonicalRole → Nat')
  for (const r of rbac.CANONICAL_ROLES) {
    push(`  | .${r} => ${rbac.ROLE_RANK[r]}`)
  }
  push('')

  // 2. AdminAction & ROLE_PERMISSIONS
  push('inductive AdminAction where')
  for (const a of rbac.ADMIN_ACTIONS) push(`  | ${a}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allAdminActions : List AdminAction := [${rbac.ADMIN_ACTIONS.map((a) => `.${a}`).join(', ')}]`, '')

  push('def canRolePerform (role : CanonicalRole) (action : AdminAction) : Bool :=')
  push('  match role, action with')
  for (const r of rbac.CANONICAL_ROLES) {
    const allowed = rbac.ROLE_PERMISSIONS[r]
    for (const a of allowed) {
      push(`  | .${r}, .${a} => true`)
    }
  }
  push('  | _, _ => false', '')

  push('def isAdminPortalRole (role : CanonicalRole) : Bool :=')
  push('  canRolePerform role .read_dashboard', '')

  push('def canGrantRole (actor target : CanonicalRole) (isSelf : Bool) : Bool :=')
  push('  if !canRolePerform actor .grant_admin_access then false')
  push('  else if roleRank actor < roleRank target then false')
  push('  else if isSelf && target != .admin then false')
  push('  else true', '')

  // 3. MetadataField (SELF_UPDATABLE vs PRIVILEGED)
  const allMetaFields = [...rbac.SELF_UPDATABLE_METADATA_FIELDS, ...rbac.PRIVILEGED_METADATA_FIELDS]
  push('inductive MetadataField where')
  for (const f of allMetaFields) push(`  | ${f}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allMetadataFields : List MetadataField := [${allMetaFields.map((f) => `.${f}`).join(', ')}]`, '')

  push('def isSelfUpdatableField : MetadataField → Bool')
  for (const f of rbac.SELF_UPDATABLE_METADATA_FIELDS) push(`  | .${f} => true`)
  push('  | _ => false', '')

  push('def isPrivilegedField : MetadataField → Bool')
  for (const f of rbac.PRIVILEGED_METADATA_FIELDS) push(`  | .${f} => true`)
  push('  | _ => false', '')

  // 4. ArticleStatus & ARTICLE_TRANSITIONS & Autosave
  push('inductive ArticleStatus where')
  for (const s of workflows.ARTICLE_STATUSES) push(`  | ${s}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allArticleStatuses : List ArticleStatus := [${workflows.ARTICLE_STATUSES.map((s) => `.${s}`).join(', ')}]`, '')

  push('def canTransitionArticle (src dst : ArticleStatus) : Bool :=')
  push('  match src, dst with')
  for (const s of workflows.ARTICLE_STATUSES) {
    for (const d of workflows.ARTICLE_TRANSITIONS[s]) {
      push(`  | .${s}, .${d} => true`)
    }
  }
  push('  | _, _ => false', '')

  push('def canApplyAutosave (status : ArticleStatus) (currentVersion incomingBaseVersion : Nat) : Bool :=')
  push('  match status with')
  push('  | .archived => false')
  push('  | _ => incomingBaseVersion == currentVersion', '')

  // 5. VerificationStatus & VERIFICATION_TRANSITIONS
  push('inductive VerificationStatus where')
  for (const s of workflows.VERIFICATION_STATUSES) push(`  | ${s}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allVerificationStatuses : List VerificationStatus := [${workflows.VERIFICATION_STATUSES.map((s) => `.${s}`).join(', ')}]`, '')

  push('def canTransitionVerification (src dst : VerificationStatus) : Bool :=')
  push('  match src, dst with')
  for (const s of workflows.VERIFICATION_STATUSES) {
    for (const d of workflows.VERIFICATION_TRANSITIONS[s]) {
      push(`  | .${s}, .${d} => true`)
    }
  }
  push('  | _, _ => false', '')

  push('def canRoleReviewVerification (role : CanonicalRole) (src dst : VerificationStatus) : Bool :=')
  push('  canRolePerform role .review_verifications && canTransitionVerification src dst', '')

  // 6. ModerationStatus & MODERATION_TRANSITIONS
  push('inductive ModerationStatus where')
  for (const s of workflows.MODERATION_STATUSES) push(`  | ${s}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allModerationStatuses : List ModerationStatus := [${workflows.MODERATION_STATUSES.map((s) => `.${s}`).join(', ')}]`, '')

  push('def canTransitionModeration (src dst : ModerationStatus) : Bool :=')
  push('  match src, dst with')
  for (const s of workflows.MODERATION_STATUSES) {
    for (const d of workflows.MODERATION_TRANSITIONS[s]) {
      push(`  | .${s}, .${d} => true`)
    }
  }
  push('  | _, _ => false', '')

  push('def canRoleModerateComment (role : CanonicalRole) (src dst : ModerationStatus) : Bool :=')
  push('  canRolePerform role .moderate_comments && canTransitionModeration src dst', '')

  // 7. MediaMime & ALLOWED_MEDIA_MIMES & VERIFICATION_ALLOWED_MIMES
  push('inductive MediaMime where')
  for (const m of policy.KNOWN_MEDIA_MIMES) {
    const ctor = MIME_CTOR[m]
    if (!ctor) throw new Error(`Missing MIME constructor mapping for ${m}`)
    push(`  | ${ctor}`)
  }
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allMediaMimes : List MediaMime := [${policy.KNOWN_MEDIA_MIMES.map((m) => `.${MIME_CTOR[m]}`).join(', ')}]`, '')

  push('def isAllowedMediaMime : MediaMime → Bool')
  for (const m of policy.ALLOWED_MEDIA_MIMES) push(`  | .${MIME_CTOR[m]} => true`)
  push('  | _ => false', '')

  push('def isAllowedVerificationMime : MediaMime → Bool')
  for (const m of policy.VERIFICATION_ALLOWED_MIMES) push(`  | .${MIME_CTOR[m]} => true`)
  push('  | _ => false', '')

  // 8. UrlScheme & ALLOWED_LINK_SCHEMES & ALLOWED_OUTBOUND_FETCH_SCHEMES
  push('inductive UrlScheme where')
  for (const s of policy.KNOWN_URL_SCHEMES) {
    const ctor = SCHEME_CTOR[s]
    if (!ctor) throw new Error(`Missing URL scheme constructor mapping for ${s}`)
    push(`  | ${ctor}`)
  }
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allUrlSchemes : List UrlScheme := [${policy.KNOWN_URL_SCHEMES.map((s) => `.${SCHEME_CTOR[s]}`).join(', ')}]`, '')

  push('def isAllowedLinkScheme : UrlScheme → Bool')
  for (const s of policy.ALLOWED_LINK_SCHEMES) push(`  | .${SCHEME_CTOR[s]} => true`)
  push('  | _ => false', '')

  push('def isAllowedOutboundScheme : UrlScheme → Bool')
  for (const s of policy.ALLOWED_OUTBOUND_FETCH_SCHEMES) push(`  | .${SCHEME_CTOR[s]} => true`)
  push('  | _ => false', '')

  // 9. ApiErrorCode & API_ERROR_STATUS_MAP
  push('inductive ApiErrorCode where')
  for (const c of policy.API_ERROR_CODES) push(`  | ${toCamelCase(c)}`)
  push('  deriving Repr, DecidableEq, BEq', '')
  push(`def allApiErrorCodes : List ApiErrorCode := [${policy.API_ERROR_CODES.map((c) => `.${toCamelCase(c)}`).join(', ')}]`, '')

  push('def errorCodeStatus : ApiErrorCode → Nat')
  for (const c of policy.API_ERROR_CODES) {
    push(`  | .${toCamelCase(c)} => ${policy.API_ERROR_STATUS_MAP[c]}`)
  }
  push('')

  // 10. Security numeric bounds
  push(
    `def maxJsonBytes : Nat := ${policy.SECURITY_LIMITS.jsonDefaultBytes}`,
    `def maxChatBytes : Nat := ${policy.SECURITY_LIMITS.chatMessageBytes}`,
    `def maxWebhookBytes : Nat := ${policy.SECURITY_LIMITS.webhookBytes}`,
    `def maxImportBytes : Nat := ${policy.SECURITY_LIMITS.articleImportBytes}`,
    `def maxMediaUploadBytes : Nat := ${policy.SECURITY_LIMITS.mediaUploadBytes}`,
    `def maxImportArticles : Nat := ${policy.SECURITY_LIMITS.maxImportArticles}`,
    `def maxRateLimitEntries : Nat := ${policy.SECURITY_LIMITS.maxRateLimitEntries}`,
    `def maxRedirects : Nat := ${policy.SECURITY_LIMITS.maxRedirects}`,
    `def maxOutboundResponseBytes : Nat := ${policy.SECURITY_LIMITS.maxOutboundResponseBytes}`,
    `def maxMultipartParts : Nat := ${policy.SECURITY_LIMITS.maxMultipartParts}`,
    '',
    'end DentistryTables',
    ''
  )

  return lines.join('\n')
}

const generated = renderLean()
const isCheck = process.argv.includes('--check')

if (isCheck) {
  if (!fs.existsSync(outputPath)) {
    console.error(`[export_state_tables] Missing generated file: ${outputPath}`)
    process.exit(1)
  }
  const existing = fs.readFileSync(outputPath, 'utf8')
  if (existing !== generated) {
    console.error('[export_state_tables] DRIFT DETECTED: formal/lean/DentistryTables/Generated.lean is out of sync with lib/state/*.ts')
    process.exit(1)
  }
  console.log('[export_state_tables] OK: Generated.lean matches live lib/state/ tables.')
} else {
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  fs.writeFileSync(outputPath, generated, 'utf8')
  console.log(`[export_state_tables] Wrote ${outputPath} (${generated.split('\n').length} lines)`)
}
