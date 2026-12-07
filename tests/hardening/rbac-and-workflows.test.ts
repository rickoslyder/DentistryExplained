import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ADMIN_ACTIONS,
  ASSIGNABLE_USER_ROLES,
  CANONICAL_ROLES,
  PRIVILEGED_METADATA_FIELDS,
  ROLE_PERMISSIONS,
  SELF_UPDATABLE_METADATA_FIELDS,
  canGrantRole,
  canRolePerform,
  canUserSelfUpdateField,
  isAdminPortalRole,
  isAssignableUserRole,
  isPrivilegedMetadataField,
  normalizeRole,
} from '@/lib/state/rbac'
import {
  ARTICLE_STATUSES,
  MODERATION_STATUSES,
  VERIFICATION_STATUSES,
  canApplyAutosave,
  canRoleModerateComment,
  canRoleReviewVerification,
  canTransitionArticleStatus,
  canTransitionModeration,
  canTransitionVerification,
  isTerminalModerationStatus,
  isTerminalVerificationStatus,
  normalizeArticleStatus,
  normalizeModerationStatus,
  normalizeVerificationStatus,
  toDatabaseVerificationStatus,
} from '@/lib/state/workflows'

test('RBAC: fail-closed role normalization', () => {
  assert.equal(normalizeRole(null), 'patient')
  assert.equal(normalizeRole(undefined), 'patient')
  assert.equal(normalizeRole(''), 'patient')
  assert.equal(normalizeRole('superadmin'), 'patient')
  assert.equal(normalizeRole('__proto__'), 'patient')
  assert.equal(normalizeRole('user', 'patient'), 'patient')
  assert.equal(normalizeRole('user', 'professional'), 'professional')
  assert.equal(normalizeRole('ADMIN'), 'admin')
  assert.equal(normalizeRole('  editor '), 'editor')
  assert.equal(normalizeRole('moderator'), 'moderator')
})

test('RBAC: non-privileged roles have zero admin permissions', () => {
  for (const action of ADMIN_ACTIONS) {
    assert.equal(canRolePerform('patient', action), false, `patient must not perform ${action}`)
    assert.equal(canRolePerform('professional', action), false, `professional must not perform ${action}`)
    assert.equal(canRolePerform('admin', action), true, `admin must perform ${action}`)
  }
  assert.equal(isAdminPortalRole('patient'), false)
  assert.equal(isAdminPortalRole('professional'), false)
  assert.equal(isAdminPortalRole('moderator'), true)
  assert.equal(isAdminPortalRole('editor'), true)
  assert.equal(isAdminPortalRole('admin'), true)
})

test('RBAC: non-admin roles cannot escalate privileges or manage users/settings/verifications', () => {
  const adminOnlyActions = [
    'delete_articles',
    'review_verifications',
    'manage_users',
    'manage_settings',
    'grant_admin_access',
    'manage_cache',
    'view_analytics',
    'manage_email_templates',
  ] as const

  for (const role of CANONICAL_ROLES) {
    if (role === 'admin') continue
    for (const action of adminOnlyActions) {
      assert.equal(canRolePerform(role, action), false, `${role} must not perform ${action}`)
    }
  }
})

test('RBAC: role grant guard prevents unauthorized grants and self-demotion', () => {
  for (const role of CANONICAL_ROLES) {
    if (role !== 'admin') {
      assert.equal(canGrantRole(role, 'admin', false), false)
      assert.equal(canGrantRole(role, 'editor', false), false)
    }
  }
  assert.equal(canGrantRole('admin', 'editor', false), true)
  assert.equal(canGrantRole('admin', 'admin', true), true)
  assert.equal(canGrantRole('admin', 'patient', true), false)
  assert.equal(canGrantRole('admin', 'editor', true), false)
})

test('RBAC: self-updatable metadata fields are strictly disjoint from privileged fields', () => {
  for (const priv of PRIVILEGED_METADATA_FIELDS) {
    assert.equal(canUserSelfUpdateField(priv), false, `privileged field ${priv} must not be self-updatable`)
    assert.equal(isPrivilegedMetadataField(priv), true)
  }
  for (const field of SELF_UPDATABLE_METADATA_FIELDS) {
    assert.equal(canUserSelfUpdateField(field), true)
    assert.equal(isPrivilegedMetadataField(field), false)
  }
  assert.equal(canUserSelfUpdateField('__proto__'), false)
  assert.equal(canUserSelfUpdateField('constructor'), false)

  for (const assignable of ASSIGNABLE_USER_ROLES) {
    assert.equal(isAssignableUserRole(assignable), true)
  }
  assert.equal(isAssignableUserRole('root'), false)
  assert.equal(ROLE_PERMISSIONS.admin.length, ADMIN_ACTIONS.length)
})

test('Article lifecycle: published cannot directly revert to draft; archived cannot directly publish', () => {
  assert.equal(canTransitionArticleStatus('draft', 'in_review'), true)
  assert.equal(canTransitionArticleStatus('draft', 'published'), true)
  assert.equal(canTransitionArticleStatus('in_review', 'published'), true)
  assert.equal(canTransitionArticleStatus('published', 'archived'), true)
  assert.equal(canTransitionArticleStatus('published', 'published'), true)
  assert.equal(canTransitionArticleStatus('published', 'draft'), false)
  assert.equal(canTransitionArticleStatus('published', 'in_review'), false)
  assert.equal(canTransitionArticleStatus('archived', 'published'), false)
  assert.equal(canTransitionArticleStatus('archived', 'draft'), true)
  assert.equal(normalizeArticleStatus('PUBLISHED'), 'published')
  assert.equal(normalizeArticleStatus('unknown'), null)
  assert.equal(ARTICLE_STATUSES.length, 4)
})

test('Article autosave: version fencing blocks stale overwrites and archived edits', () => {
  // Valid match increments version and targets draft_buffer
  const okDraft = canApplyAutosave('draft', 3, 3)
  assert.equal(okDraft.allowed, true)
  assert.equal(okDraft.nextVersion, 4)
  assert.equal(okDraft.targetLayer, 'draft_buffer')

  // Published article autosave still targets draft_buffer, never mutating live published status directly
  const okPublished = canApplyAutosave('published', 5, 5)
  assert.equal(okPublished.allowed, true)
  assert.equal(okPublished.nextVersion, 6)
  assert.equal(okPublished.targetLayer, 'draft_buffer')

  // Stale autosave (base version < current) is rejected
  const stale = canApplyAutosave('published', 5, 4)
  assert.equal(stale.allowed, false)
  assert.equal(stale.targetLayer, 'rejected')

  // Future/forged version rejected
  const future = canApplyAutosave('draft', 2, 9)
  assert.equal(future.allowed, false)

  // Archived article cannot be autosaved even with matching version
  const archived = canApplyAutosave('archived', 2, 2)
  assert.equal(archived.allowed, false)
})

test('Verification workflow: terminal states and role enforcement', () => {
  assert.equal(VERIFICATION_STATUSES.length, 4)
  assert.equal(canTransitionVerification('pending', 'approved'), true)
  assert.equal(canTransitionVerification('pending', 'rejected'), true)
  assert.equal(canTransitionVerification('pending', 'revoked'), false)
  assert.equal(canTransitionVerification('approved', 'revoked'), true)
  assert.equal(canTransitionVerification('approved', 'rejected'), false)
  assert.equal(canTransitionVerification('approved', 'pending'), false)

  assert.equal(isTerminalVerificationStatus('rejected'), true)
  assert.equal(isTerminalVerificationStatus('revoked'), true)
  assert.equal(isTerminalVerificationStatus('pending'), false)
  assert.equal(isTerminalVerificationStatus('approved'), false)

  // Legacy DB normalization round-trip
  assert.equal(normalizeVerificationStatus('verified'), 'approved')
  assert.equal(normalizeVerificationStatus('expired'), 'revoked')
  assert.equal(toDatabaseVerificationStatus('approved'), 'verified')
  assert.equal(toDatabaseVerificationStatus('revoked'), 'expired')

  // Only admin can review verifications
  assert.equal(canRoleReviewVerification('admin', 'pending', 'approved'), true)
  assert.equal(canRoleReviewVerification('editor', 'pending', 'approved'), false)
  assert.equal(canRoleReviewVerification('moderator', 'pending', 'approved'), false)
  assert.equal(canRoleReviewVerification('patient', 'pending', 'approved'), false)
})

test('Moderation workflow: terminal rejected state and role enforcement', () => {
  assert.equal(MODERATION_STATUSES.length, 4)
  assert.equal(canTransitionModeration('pending', 'approved'), true)
  assert.equal(canTransitionModeration('pending', 'rejected'), true)
  assert.equal(canTransitionModeration('pending', 'flagged'), true)
  assert.equal(canTransitionModeration('flagged', 'approved'), true)
  assert.equal(canTransitionModeration('flagged', 'rejected'), true)
  assert.equal(canTransitionModeration('approved', 'flagged'), true)
  assert.equal(canTransitionModeration('approved', 'rejected'), true)
  assert.equal(isTerminalModerationStatus('rejected'), true)

  for (const next of MODERATION_STATUSES) {
    assert.equal(canTransitionModeration('rejected', next), false)
  }

  assert.equal(normalizeModerationStatus('in_review'), 'flagged')
  assert.equal(canRoleModerateComment('moderator', 'pending', 'approved'), true)
  assert.equal(canRoleModerateComment('admin', 'pending', 'rejected'), true)
  assert.equal(canRoleModerateComment('editor', 'pending', 'rejected'), false)
  assert.equal(canRoleModerateComment('patient', 'pending', 'rejected'), false)
})
