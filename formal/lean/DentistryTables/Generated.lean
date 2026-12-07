/-!
  AUTO-GENERATED FROM LIVE PRODUCTION TABLES IN `lib/state/` BY `scripts/export_state_tables.mjs`.
  DO NOT EDIT BY HAND — run `node scripts/export_state_tables.mjs` to regenerate.
-/

namespace DentistryTables

inductive CanonicalRole where
  | patient
  | professional
  | moderator
  | editor
  | admin
  deriving Repr, DecidableEq, BEq

def allCanonicalRoles : List CanonicalRole := [.patient, .professional, .moderator, .editor, .admin]

def roleRank : CanonicalRole → Nat
  | .patient => 0
  | .professional => 1
  | .moderator => 2
  | .editor => 3
  | .admin => 4

inductive AdminAction where
  | read_dashboard
  | manage_articles
  | delete_articles
  | manage_media
  | moderate_comments
  | review_verifications
  | manage_users
  | manage_settings
  | grant_admin_access
  | manage_cache
  | view_analytics
  | manage_glossary
  | manage_email_templates
  | use_admin_ai
  deriving Repr, DecidableEq, BEq

def allAdminActions : List AdminAction := [.read_dashboard, .manage_articles, .delete_articles, .manage_media, .moderate_comments, .review_verifications, .manage_users, .manage_settings, .grant_admin_access, .manage_cache, .view_analytics, .manage_glossary, .manage_email_templates, .use_admin_ai]

def canRolePerform (role : CanonicalRole) (action : AdminAction) : Bool :=
  match role, action with
  | .moderator, .read_dashboard => true
  | .moderator, .moderate_comments => true
  | .editor, .read_dashboard => true
  | .editor, .manage_articles => true
  | .editor, .manage_media => true
  | .editor, .manage_glossary => true
  | .editor, .use_admin_ai => true
  | .admin, .read_dashboard => true
  | .admin, .manage_articles => true
  | .admin, .delete_articles => true
  | .admin, .manage_media => true
  | .admin, .moderate_comments => true
  | .admin, .review_verifications => true
  | .admin, .manage_users => true
  | .admin, .manage_settings => true
  | .admin, .grant_admin_access => true
  | .admin, .manage_cache => true
  | .admin, .view_analytics => true
  | .admin, .manage_glossary => true
  | .admin, .manage_email_templates => true
  | .admin, .use_admin_ai => true
  | _, _ => false

def isAdminPortalRole (role : CanonicalRole) : Bool :=
  canRolePerform role .read_dashboard

def canGrantRole (actor target : CanonicalRole) (isSelf : Bool) : Bool :=
  if !canRolePerform actor .grant_admin_access then false
  else if roleRank actor < roleRank target then false
  else if isSelf && target != .admin then false
  else true

inductive MetadataField where
  | onboardingCompleted
  | interests
  | location
  | practiceType
  | specializations
  | role
  | userType
  | verificationStatus
  | gdcNumber
  deriving Repr, DecidableEq, BEq

def allMetadataFields : List MetadataField := [.onboardingCompleted, .interests, .location, .practiceType, .specializations, .role, .userType, .verificationStatus, .gdcNumber]

def isSelfUpdatableField : MetadataField → Bool
  | .onboardingCompleted => true
  | .interests => true
  | .location => true
  | .practiceType => true
  | .specializations => true
  | _ => false

def isPrivilegedField : MetadataField → Bool
  | .role => true
  | .userType => true
  | .verificationStatus => true
  | .gdcNumber => true
  | _ => false

inductive ArticleStatus where
  | draft
  | in_review
  | published
  | archived
  deriving Repr, DecidableEq, BEq

def allArticleStatuses : List ArticleStatus := [.draft, .in_review, .published, .archived]

def canTransitionArticle (src dst : ArticleStatus) : Bool :=
  match src, dst with
  | .draft, .draft => true
  | .draft, .in_review => true
  | .draft, .published => true
  | .draft, .archived => true
  | .in_review, .draft => true
  | .in_review, .in_review => true
  | .in_review, .published => true
  | .in_review, .archived => true
  | .published, .published => true
  | .published, .archived => true
  | .archived, .archived => true
  | .archived, .draft => true
  | _, _ => false

def canApplyAutosave (status : ArticleStatus) (currentVersion incomingBaseVersion : Nat) : Bool :=
  match status with
  | .archived => false
  | _ => incomingBaseVersion == currentVersion

inductive VerificationStatus where
  | pending
  | approved
  | rejected
  | revoked
  deriving Repr, DecidableEq, BEq

def allVerificationStatuses : List VerificationStatus := [.pending, .approved, .rejected, .revoked]

def canTransitionVerification (src dst : VerificationStatus) : Bool :=
  match src, dst with
  | .pending, .approved => true
  | .pending, .rejected => true
  | .approved, .revoked => true
  | _, _ => false

def canRoleReviewVerification (role : CanonicalRole) (src dst : VerificationStatus) : Bool :=
  canRolePerform role .review_verifications && canTransitionVerification src dst

inductive ModerationStatus where
  | pending
  | approved
  | rejected
  | flagged
  deriving Repr, DecidableEq, BEq

def allModerationStatuses : List ModerationStatus := [.pending, .approved, .rejected, .flagged]

def canTransitionModeration (src dst : ModerationStatus) : Bool :=
  match src, dst with
  | .pending, .approved => true
  | .pending, .rejected => true
  | .pending, .flagged => true
  | .approved, .flagged => true
  | .approved, .rejected => true
  | .flagged, .approved => true
  | .flagged, .rejected => true
  | _, _ => false

def canRoleModerateComment (role : CanonicalRole) (src dst : ModerationStatus) : Bool :=
  canRolePerform role .moderate_comments && canTransitionModeration src dst

inductive MediaMime where
  | imageJpeg
  | imagePng
  | imageGif
  | imageWebp
  | applicationPdf
  | imageSvg
  | textHtml
  | applicationJavascript
  | applicationOctetStream
  deriving Repr, DecidableEq, BEq

def allMediaMimes : List MediaMime := [.imageJpeg, .imagePng, .imageGif, .imageWebp, .applicationPdf, .imageSvg, .textHtml, .applicationJavascript, .applicationOctetStream]

def isAllowedMediaMime : MediaMime → Bool
  | .imageJpeg => true
  | .imagePng => true
  | .imageGif => true
  | .imageWebp => true
  | .applicationPdf => true
  | _ => false

def isAllowedVerificationMime : MediaMime → Bool
  | .imageJpeg => true
  | .imagePng => true
  | .applicationPdf => true
  | _ => false

inductive UrlScheme where
  | https
  | http
  | mailto
  | javascript
  | vbscript
  | data
  | file
  | blob
  | ftp
  deriving Repr, DecidableEq, BEq

def allUrlSchemes : List UrlScheme := [.https, .http, .mailto, .javascript, .vbscript, .data, .file, .blob, .ftp]

def isAllowedLinkScheme : UrlScheme → Bool
  | .https => true
  | .http => true
  | .mailto => true
  | _ => false

def isAllowedOutboundScheme : UrlScheme → Bool
  | .https => true
  | .http => true
  | _ => false

inductive ApiErrorCode where
  | badRequest
  | invalidInput
  | unauthorized
  | forbidden
  | notFound
  | conflict
  | payloadTooLarge
  | unprocessableEntity
  | rateLimitExceeded
  | clientClosedRequest
  | internalError
  | badGateway
  | serviceUnavailable
  deriving Repr, DecidableEq, BEq

def allApiErrorCodes : List ApiErrorCode := [.badRequest, .invalidInput, .unauthorized, .forbidden, .notFound, .conflict, .payloadTooLarge, .unprocessableEntity, .rateLimitExceeded, .clientClosedRequest, .internalError, .badGateway, .serviceUnavailable]

def errorCodeStatus : ApiErrorCode → Nat
  | .badRequest => 400
  | .invalidInput => 400
  | .unauthorized => 401
  | .forbidden => 403
  | .notFound => 404
  | .conflict => 409
  | .payloadTooLarge => 413
  | .unprocessableEntity => 422
  | .rateLimitExceeded => 429
  | .clientClosedRequest => 499
  | .internalError => 500
  | .badGateway => 502
  | .serviceUnavailable => 503

def maxJsonBytes : Nat := 262144
def maxChatBytes : Nat := 51200
def maxWebhookBytes : Nat := 262144
def maxImportBytes : Nat := 5242880
def maxMediaUploadBytes : Nat := 10485760
def maxImportArticles : Nat := 500
def maxRateLimitEntries : Nat := 10000
def maxRedirects : Nat := 3
def maxOutboundResponseBytes : Nat := 10485760
def maxMultipartParts : Nat := 100

end DentistryTables
