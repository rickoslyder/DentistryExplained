/**
 * Canonical pure state machines for core DentistryExplained lifecycles:
 * 1. Article Editorial & Autosave Lifecycle
 * 2. Professional Verification Workflow
 * 3. Comment Moderation Lifecycle
 *
 * Pure Layer-0 module: zero I/O, 100% live-consumed at runtime and exported to Lean 4.
 */

import { canRolePerform } from './rbac'
import type { CanonicalRole } from './rbac'

// ============================================================================
// 1. Article Editorial & Autosave State Machine
// ============================================================================

export const ARTICLE_STATUSES = [
  'draft',
  'in_review',
  'published',
  'archived',
] as const

export type ArticleStatus = (typeof ARTICLE_STATUSES)[number]

export const ARTICLE_TRANSITIONS: Readonly<Record<ArticleStatus, readonly ArticleStatus[]>> = {
  draft: ['draft', 'in_review', 'published', 'archived'],
  in_review: ['draft', 'in_review', 'published', 'archived'],
  published: ['published', 'archived'],
  archived: ['archived', 'draft'],
}

export function normalizeArticleStatus(raw: string | null | undefined): ArticleStatus | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if ((ARTICLE_STATUSES as readonly string[]).includes(value)) {
    return value as ArticleStatus
  }
  return null
}

export function canTransitionArticleStatus(from: ArticleStatus, to: ArticleStatus): boolean {
  if (!Object.prototype.hasOwnProperty.call(ARTICLE_TRANSITIONS, from)) {
    return false
  }
  return ARTICLE_TRANSITIONS[from].includes(to)
}

export interface AutosaveDecision {
  allowed: boolean
  nextVersion: number
  targetLayer: 'draft_buffer' | 'rejected'
  reason?: string
}

/**
 * Optimistic concurrency & lifecycle fencing for editor autosaves:
 * - Never allows autosave on an archived article.
 * - Requires exact version match (incomingBaseVersion === currentVersion) to prevent stale overwrites.
 * - Always writes to the separate draft buffer ('draft_buffer'), never reverting a published article.
 */
export function canApplyAutosave(
  currentStatus: ArticleStatus,
  currentVersion: number,
  incomingBaseVersion: number
): AutosaveDecision {
  if (!Number.isInteger(currentVersion) || currentVersion < 0) {
    return {
      allowed: false,
      nextVersion: currentVersion,
      targetLayer: 'rejected',
      reason: 'Invalid current version',
    }
  }
  if (!Number.isInteger(incomingBaseVersion) || incomingBaseVersion < 0) {
    return {
      allowed: false,
      nextVersion: currentVersion,
      targetLayer: 'rejected',
      reason: 'Invalid base version',
    }
  }
  if (currentStatus === 'archived') {
    return {
      allowed: false,
      nextVersion: currentVersion,
      targetLayer: 'rejected',
      reason: 'Cannot autosave an archived article',
    }
  }
  if (incomingBaseVersion !== currentVersion) {
    return {
      allowed: false,
      nextVersion: currentVersion,
      targetLayer: 'rejected',
      reason: 'Stale version conflict: reload latest content before saving',
    }
  }
  return {
    allowed: true,
    nextVersion: currentVersion + 1,
    targetLayer: 'draft_buffer',
  }
}

// ============================================================================
// 2. Professional Verification Workflow State Machine
// ============================================================================

export const VERIFICATION_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'revoked',
] as const

export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number]

export const VERIFICATION_TRANSITIONS: Readonly<Record<VerificationStatus, readonly VerificationStatus[]>> = {
  pending: ['approved', 'rejected'],
  approved: ['revoked'],
  rejected: [],
  revoked: [],
}

/**
 * Normalizes legacy DB verification statuses ('verified' -> 'approved', 'expired' -> 'revoked').
 */
export function normalizeVerificationStatus(raw: string | null | undefined): VerificationStatus | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (value === 'verified') return 'approved'
  if (value === 'expired') return 'revoked'
  if ((VERIFICATION_STATUSES as readonly string[]).includes(value)) {
    return value as VerificationStatus
  }
  return null
}

/**
 * Maps canonical VerificationStatus back to legacy Supabase column values where 'verified' is stored.
 */
export function toDatabaseVerificationStatus(
  status: VerificationStatus
): 'pending' | 'verified' | 'rejected' | 'expired' {
  if (status === 'approved') return 'verified'
  if (status === 'revoked') return 'expired'
  return status
}

export function canTransitionVerification(
  from: VerificationStatus,
  to: VerificationStatus
): boolean {
  if (!Object.prototype.hasOwnProperty.call(VERIFICATION_TRANSITIONS, from)) {
    return false
  }
  return VERIFICATION_TRANSITIONS[from].includes(to)
}

export function isTerminalVerificationStatus(status: VerificationStatus): boolean {
  return VERIFICATION_TRANSITIONS[status].length === 0
}

export function canRoleReviewVerification(
  role: CanonicalRole,
  from: VerificationStatus,
  to: VerificationStatus
): boolean {
  return canRolePerform(role, 'review_verifications') && canTransitionVerification(from, to)
}

// ============================================================================
// 3. Comment Moderation Lifecycle State Machine
// ============================================================================

export const MODERATION_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'flagged',
] as const

export type ModerationStatus = (typeof MODERATION_STATUSES)[number]

export const MODERATION_TRANSITIONS: Readonly<Record<ModerationStatus, readonly ModerationStatus[]>> = {
  pending: ['approved', 'rejected', 'flagged'],
  flagged: ['approved', 'rejected'],
  approved: ['flagged', 'rejected'],
  rejected: [],
}

export function normalizeModerationStatus(raw: string | null | undefined): ModerationStatus | null {
  if (typeof raw !== 'string') return null
  const value = raw.trim().toLowerCase()
  if (value === 'in_review') return 'flagged'
  if ((MODERATION_STATUSES as readonly string[]).includes(value)) {
    return value as ModerationStatus
  }
  return null
}

export function canTransitionModeration(
  from: ModerationStatus,
  to: ModerationStatus
): boolean {
  if (!Object.prototype.hasOwnProperty.call(MODERATION_TRANSITIONS, from)) {
    return false
  }
  return MODERATION_TRANSITIONS[from].includes(to)
}

export function isTerminalModerationStatus(status: ModerationStatus): boolean {
  return MODERATION_TRANSITIONS[status].length === 0
}

export function canRoleModerateComment(
  role: CanonicalRole,
  from: ModerationStatus,
  to: ModerationStatus
): boolean {
  return canRolePerform(role, 'moderate_comments') && canTransitionModeration(from, to)
}
