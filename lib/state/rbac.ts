/**
 * Canonical Role-Based Access Control (RBAC) policy table.
 * Pure Layer-0 module: zero I/O, zero side effects.
 * Live-consumed by auth guards, server actions, and exported to Lean 4 for formal verification.
 */

export const CANONICAL_ROLES = [
  'patient',
  'professional',
  'moderator',
  'editor',
  'admin',
] as const

export type CanonicalRole = (typeof CANONICAL_ROLES)[number]

export const USER_TYPES = ['patient', 'professional'] as const
export type UserType = (typeof USER_TYPES)[number]

export const ASSIGNABLE_USER_ROLES = [
  'user',
  'moderator',
  'editor',
  'admin',
] as const

export type AssignableUserRole = (typeof ASSIGNABLE_USER_ROLES)[number]

export const ADMIN_ACTIONS = [
  'read_dashboard',
  'manage_articles',
  'delete_articles',
  'manage_media',
  'moderate_comments',
  'review_verifications',
  'manage_users',
  'manage_settings',
  'grant_admin_access',
  'manage_cache',
  'view_analytics',
  'manage_glossary',
  'manage_email_templates',
  'use_admin_ai',
] as const

export type AdminAction = (typeof ADMIN_ACTIONS)[number]

export const ROLE_RANK: Readonly<Record<CanonicalRole, number>> = {
  patient: 0,
  professional: 1,
  moderator: 2,
  editor: 3,
  admin: 4,
}

export const ROLE_PERMISSIONS: Readonly<Record<CanonicalRole, readonly AdminAction[]>> = {
  patient: [],
  professional: [],
  moderator: [
    'read_dashboard',
    'moderate_comments',
  ],
  editor: [
    'read_dashboard',
    'manage_articles',
    'manage_media',
    'manage_glossary',
    'use_admin_ai',
  ],
  admin: [
    'read_dashboard',
    'manage_articles',
    'delete_articles',
    'manage_media',
    'moderate_comments',
    'review_verifications',
    'manage_users',
    'manage_settings',
    'grant_admin_access',
    'manage_cache',
    'view_analytics',
    'manage_glossary',
    'manage_email_templates',
    'use_admin_ai',
  ],
}

export const SELF_UPDATABLE_METADATA_FIELDS = [
  'onboardingCompleted',
  'interests',
  'location',
  'practiceType',
  'specializations',
] as const

export type SelfUpdatableMetadataField = (typeof SELF_UPDATABLE_METADATA_FIELDS)[number]

export const PRIVILEGED_METADATA_FIELDS = [
  'role',
  'userType',
  'verificationStatus',
  'gdcNumber',
] as const

export type PrivilegedMetadataField = (typeof PRIVILEGED_METADATA_FIELDS)[number]

/**
 * Fail-closed normalization from database/Clerk role strings to CanonicalRole.
 * Unknown or null inputs always resolve to 'patient' (or 'professional' if userType is 'professional').
 */
export function normalizeRole(
  rawRole: string | null | undefined,
  userType?: string | null
): CanonicalRole {
  const normalized = typeof rawRole === 'string' ? rawRole.trim().toLowerCase() : ''
  if (normalized === 'admin') return 'admin'
  if (normalized === 'editor') return 'editor'
  if (normalized === 'moderator') return 'moderator'
  if (normalized === 'professional') return 'professional'
  const normalizedType = typeof userType === 'string' ? userType.trim().toLowerCase() : ''
  if (normalizedType === 'professional') return 'professional'
  return 'patient'
}

export function isAssignableUserRole(role: string): role is AssignableUserRole {
  return (ASSIGNABLE_USER_ROLES as readonly string[]).includes(role)
}

export function canRolePerform(role: CanonicalRole, action: AdminAction): boolean {
  if (!Object.prototype.hasOwnProperty.call(ROLE_PERMISSIONS, role)) {
    return false
  }
  return ROLE_PERMISSIONS[role].includes(action)
}

export function isAdminPortalRole(role: CanonicalRole): boolean {
  return canRolePerform(role, 'read_dashboard')
}

/**
 * Role grant/change guard:
 * - Only 'admin' may change roles.
 * - An admin cannot self-demote (prevents accidental lockout).
 */
export function canGrantRole(
  actorRole: CanonicalRole,
  targetRole: CanonicalRole,
  isSelf: boolean
): boolean {
  if (!canRolePerform(actorRole, 'grant_admin_access')) {
    return false
  }
  if (ROLE_RANK[actorRole] < ROLE_RANK[targetRole]) {
    return false
  }
  if (isSelf && targetRole !== 'admin') {
    return false
  }
  return true
}

export function canUserSelfUpdateField(field: string): field is SelfUpdatableMetadataField {
  return (SELF_UPDATABLE_METADATA_FIELDS as readonly string[]).includes(field)
}

export function isPrivilegedMetadataField(field: string): field is PrivilegedMetadataField {
  return (PRIVILEGED_METADATA_FIELDS as readonly string[]).includes(field)
}
