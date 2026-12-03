import DentistryTables.Generated

/-!
  Behavioral safety & security invariants over the LIVE-exported
  DentistryExplained state machines and policy tables.
  Zero `sorry`, zero `native_decide`, zero custom axioms.
-/

namespace DentistryTables

-- ============================================================================
-- 1. Constructor-list completeness (9 inductive universes)
-- ============================================================================

theorem allCanonicalRoles_complete : ∀ r : CanonicalRole, r ∈ allCanonicalRoles := by
  intro r; cases r <;> simp [allCanonicalRoles]

theorem allAdminActions_complete : ∀ a : AdminAction, a ∈ allAdminActions := by
  intro a; cases a <;> simp [allAdminActions]

theorem allMetadataFields_complete : ∀ f : MetadataField, f ∈ allMetadataFields := by
  intro f; cases f <;> simp [allMetadataFields]

theorem allArticleStatuses_complete : ∀ s : ArticleStatus, s ∈ allArticleStatuses := by
  intro s; cases s <;> simp [allArticleStatuses]

theorem allVerificationStatuses_complete : ∀ s : VerificationStatus, s ∈ allVerificationStatuses := by
  intro s; cases s <;> simp [allVerificationStatuses]

theorem allModerationStatuses_complete : ∀ s : ModerationStatus, s ∈ allModerationStatuses := by
  intro s; cases s <;> simp [allModerationStatuses]

theorem allMediaMimes_complete : ∀ m : MediaMime, m ∈ allMediaMimes := by
  intro m; cases m <;> simp [allMediaMimes]

theorem allUrlSchemes_complete : ∀ s : UrlScheme, s ∈ allUrlSchemes := by
  intro s; cases s <;> simp [allUrlSchemes]

theorem allApiErrorCodes_complete : ∀ c : ApiErrorCode, c ∈ allApiErrorCodes := by
  intro c; cases c <;> simp [allApiErrorCodes]

-- ============================================================================
-- 2. Fail-Closed RBAC & Privilege Non-Escalation Invariants
-- ============================================================================

theorem patient_has_no_admin_actions : ∀ a : AdminAction, canRolePerform .patient a = false := by
  intro a; cases a <;> decide

theorem professional_has_no_admin_actions : ∀ a : AdminAction, canRolePerform .professional a = false := by
  intro a; cases a <;> decide

theorem admin_has_all_admin_actions : ∀ a : AdminAction, canRolePerform .admin a = true := by
  intro a; cases a <;> decide

theorem only_admin_can_grant_access :
    ∀ r : CanonicalRole, canRolePerform r .grant_admin_access = true → r = .admin := by
  intro r; cases r <;> decide

theorem only_admin_can_manage_users :
    ∀ r : CanonicalRole, canRolePerform r .manage_users = true → r = .admin := by
  intro r; cases r <;> decide

theorem only_admin_can_manage_settings :
    ∀ r : CanonicalRole, canRolePerform r .manage_settings = true → r = .admin := by
  intro r; cases r <;> decide

theorem only_admin_can_review_verifications :
    ∀ r : CanonicalRole, canRolePerform r .review_verifications = true → r = .admin := by
  intro r; cases r <;> decide

theorem only_admin_can_delete_articles :
    ∀ r : CanonicalRole, canRolePerform r .delete_articles = true → r = .admin := by
  intro r; cases r <;> decide

theorem only_admin_can_manage_cache_and_analytics :
    ∀ r : CanonicalRole,
      (canRolePerform r .manage_cache = true → r = .admin) ∧
      (canRolePerform r .view_analytics = true → r = .admin) ∧
      (canRolePerform r .manage_email_templates = true → r = .admin) := by
  intro r; cases r <;> decide

theorem grant_role_requires_admin_and_forbids_self_demotion :
    ∀ (actor target : CanonicalRole) (isSelf : Bool),
      canGrantRole actor target isSelf = true →
      actor = .admin ∧ (isSelf = true → target = .admin) := by
  intro actor target isSelf
  cases actor <;> cases target <;> cases isSelf <;> decide

theorem portal_access_iff_rank_at_least_two :
    ∀ r : CanonicalRole, isAdminPortalRole r = true ↔ roleRank r ≥ 2 := by
  intro r; cases r <;> decide

theorem self_updatable_and_privileged_metadata_disjoint :
    ∀ f : MetadataField,
      (isSelfUpdatableField f = true → isPrivilegedField f = false) ∧
      (isPrivilegedField f = true → isSelfUpdatableField f = false) := by
  intro f; cases f <;> decide

-- ============================================================================
-- 3. Article Editorial & Autosave Concurrency Invariants
-- ============================================================================

theorem published_never_reverts_to_draft_or_review :
    canTransitionArticle .published .draft = false ∧
    canTransitionArticle .published .in_review = false := by
  decide

theorem archived_never_publishes_directly :
    canTransitionArticle .archived .published = false ∧
    canTransitionArticle .archived .in_review = false := by
  decide

theorem autosave_archived_always_rejected :
    ∀ (cur inc : Nat), canApplyAutosave .archived cur inc = false := by
  intro cur inc
  rfl

theorem autosave_stale_version_always_rejected :
    ∀ (s : ArticleStatus) (cur inc : Nat),
      inc ≠ cur → canApplyAutosave s cur inc = false := by
  intro s cur inc hne
  cases s <;> simp [canApplyAutosave, hne]

-- ============================================================================
-- 4. Professional Verification & Comment Moderation Invariants
-- ============================================================================

theorem verification_rejected_and_revoked_terminal :
    ∀ dst : VerificationStatus,
      canTransitionVerification .rejected dst = false ∧
      canTransitionVerification .revoked dst = false := by
  intro dst; cases dst <;> decide

theorem verification_approved_only_transitions_to_revoked :
    ∀ dst : VerificationStatus,
      canTransitionVerification .approved dst = true → dst = .revoked := by
  intro dst; cases dst <;> decide

theorem verification_review_requires_admin :
    ∀ (r : CanonicalRole) (src dst : VerificationStatus),
      canRoleReviewVerification r src dst = true →
      r = .admin ∧ canTransitionVerification src dst = true := by
  intro r src dst
  cases r <;> cases src <;> cases dst <;> decide

theorem moderation_rejected_is_terminal :
    ∀ dst : ModerationStatus, canTransitionModeration .rejected dst = false := by
  intro dst; cases dst <;> decide

theorem moderation_requires_moderator_or_admin :
    ∀ (r : CanonicalRole) (src dst : ModerationStatus),
      canRoleModerateComment r src dst = true →
      (r = .moderator ∨ r = .admin) ∧ canTransitionModeration src dst = true := by
  intro r src dst
  cases r <;> cases src <;> cases dst <;> decide

-- ============================================================================
-- 5. Media MIME, URL Scheme & API Boundary Policy Invariants
-- ============================================================================

theorem svg_and_active_mimes_always_rejected :
    isAllowedMediaMime .imageSvg = false ∧
    isAllowedMediaMime .textHtml = false ∧
    isAllowedMediaMime .applicationJavascript = false ∧
    isAllowedMediaMime .applicationOctetStream = false ∧
    isAllowedVerificationMime .imageSvg = false := by
  decide

theorem verification_mimes_subset_of_media_mimes :
    ∀ m : MediaMime, isAllowedVerificationMime m = true → isAllowedMediaMime m = true := by
  intro m; cases m <;> decide

theorem dangerous_url_schemes_always_rejected :
    ∀ s : UrlScheme,
      (s = .javascript ∨ s = .vbscript ∨ s = .data ∨ s = .file ∨ s = .blob ∨ s = .ftp) →
      isAllowedLinkScheme s = false ∧ isAllowedOutboundScheme s = false := by
  intro s; cases s <;> decide

theorem outbound_schemes_subset_of_link_schemes :
    ∀ s : UrlScheme, isAllowedOutboundScheme s = true → isAllowedLinkScheme s = true := by
  intro s; cases s <;> decide

theorem api_error_status_codes_valid_and_exact :
    (∀ c : ApiErrorCode, 400 ≤ errorCodeStatus c ∧ errorCodeStatus c ≤ 599) ∧
    errorCodeStatus .unauthorized = 401 ∧
    errorCodeStatus .forbidden = 403 ∧
    errorCodeStatus .payloadTooLarge = 413 ∧
    errorCodeStatus .clientClosedRequest = 499 := by
  refine ⟨?_, by decide, by decide, by decide, by decide⟩
  intro c; cases c <;> decide

theorem security_limits_positive_and_monotone :
    0 < maxChatBytes ∧
    maxChatBytes ≤ maxJsonBytes ∧
    maxJsonBytes ≤ maxImportBytes ∧
    maxImportBytes ≤ maxMediaUploadBytes ∧
    0 < maxWebhookBytes ∧
    0 < maxImportArticles ∧
    0 < maxRateLimitEntries ∧
    0 < maxRedirects ∧
    0 < maxOutboundResponseBytes ∧
    0 < maxMultipartParts := by
  decide

end DentistryTables
