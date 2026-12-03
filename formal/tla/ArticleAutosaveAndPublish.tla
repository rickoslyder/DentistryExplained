---------------------- MODULE ArticleAutosaveAndPublish ----------------------
EXTENDS Naturals

CONSTANTS
  Editors,
  MaxVersion,
  BugSkipVersionFence,
  BugAutosaveRevertsPublished,
  BugAllowArchivedAutosave

VARIABLES
  articleStatus,
  prevStatus,
  articleVersion,
  publishedVersion,
  liveContentVer,
  draftBufferVer,
  archivedDraftVer,
  inFlight

vars == <<
  articleStatus,
  prevStatus,
  articleVersion,
  publishedVersion,
  liveContentVer,
  draftBufferVer,
  archivedDraftVer,
  inFlight
>>

Statuses == {"draft", "in_review", "published", "archived"}

TypeOK ==
  /\ articleStatus \in Statuses
  /\ prevStatus \in Statuses
  /\ articleVersion \in 0..MaxVersion
  /\ publishedVersion \in 0..MaxVersion
  /\ liveContentVer \in 0..MaxVersion
  /\ draftBufferVer \in 0..MaxVersion
  /\ archivedDraftVer \in 0..MaxVersion
  /\ inFlight \in [Editors -> [active: BOOLEAN, baseVer: 0..MaxVersion, aborted: BOOLEAN]]

Init ==
  /\ articleStatus = "draft"
  /\ prevStatus = "draft"
  /\ articleVersion = 0
  /\ publishedVersion = 0
  /\ liveContentVer = 0
  /\ draftBufferVer = 0
  /\ archivedDraftVer = 0
  /\ inFlight = [e \in Editors |-> [active |-> FALSE, baseVer |-> 0, aborted |-> FALSE]]

\* Editor initiates an autosave snapshot at current articleVersion
StartAutosave(e) ==
  /\ ~inFlight[e].active
  /\ inFlight' = [inFlight EXCEPT ![e] = [active |-> TRUE, baseVer |-> articleVersion, aborted |-> FALSE]]
  /\ UNCHANGED <<articleStatus, prevStatus, articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer>>

\* Client AbortController cancels a superseded or unmounted autosave request
SupersedeAndAbortAutosave(e) ==
  /\ inFlight[e].active
  /\ ~inFlight[e].aborted
  /\ inFlight' = [inFlight EXCEPT ![e].aborted = TRUE]
  /\ UNCHANGED <<articleStatus, prevStatus, articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer>>

\* Clean up an aborted request (HTTP 499 / client cancel — never mutates server state)
FinishAbortedAutosave(e) ==
  /\ inFlight[e].active
  /\ inFlight[e].aborted
  /\ inFlight' = [inFlight EXCEPT ![e] = [active |-> FALSE, baseVer |-> 0, aborted |-> FALSE]]
  /\ UNCHANGED <<articleStatus, prevStatus, articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer>>

\* Server commits an autosave (writes to draftBufferVer; fenced by version & non-archived status)
CommitAutosave(e) ==
  /\ inFlight[e].active
  /\ ~inFlight[e].aborted
  /\ articleVersion < MaxVersion
  /\ (BugAllowArchivedAutosave \/ articleStatus # "archived")
  /\ (BugSkipVersionFence \/ inFlight[e].baseVer = articleVersion)
  /\ LET nextVer == articleVersion + 1
         isStale == inFlight[e].baseVer < articleVersion
     IN
       /\ prevStatus' = articleStatus
       /\ articleStatus' = IF BugAutosaveRevertsPublished /\ articleStatus = "published"
                           THEN "draft"
                           ELSE articleStatus
       /\ articleVersion' = nextVer
       /\ draftBufferVer' = nextVer
       /\ liveContentVer' = IF isStale
                            THEN inFlight[e].baseVer
                            ELSE IF articleStatus = "published"
                                 THEN liveContentVer
                                 ELSE nextVer
       /\ inFlight' = [inFlight EXCEPT ![e] = [active |-> FALSE, baseVer |-> 0, aborted |-> FALSE]]
       /\ UNCHANGED <<publishedVersion, archivedDraftVer>>

\* Server rejects a stale or archived autosave with HTTP 409 Conflict
RejectStaleOrArchivedAutosave(e) ==
  /\ inFlight[e].active
  /\ ~inFlight[e].aborted
  /\ (inFlight[e].baseVer # articleVersion \/ articleStatus = "archived")
  /\ inFlight' = [inFlight EXCEPT ![e] = [active |-> FALSE, baseVer |-> 0, aborted |-> FALSE]]
  /\ UNCHANGED <<articleStatus, prevStatus, articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer>>

\* Editorial workflow: submit draft for review
SubmitForReview ==
  /\ articleStatus = "draft"
  /\ prevStatus' = articleStatus
  /\ articleStatus' = "in_review"
  /\ UNCHANGED <<articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer, inFlight>>

\* Editorial workflow: publish from draft or in_review
PublishArticle ==
  /\ articleStatus \in {"draft", "in_review"}
  /\ articleVersion < MaxVersion
  /\ LET nextVer == articleVersion + 1 IN
       /\ prevStatus' = articleStatus
       /\ articleStatus' = "published"
       /\ articleVersion' = nextVer
       /\ publishedVersion' = nextVer
       /\ liveContentVer' = nextVer
       /\ draftBufferVer' = nextVer
       /\ UNCHANGED <<archivedDraftVer, inFlight>>

\* Editorial workflow: archive a published article
ArchiveArticle ==
  /\ articleStatus = "published"
  /\ prevStatus' = articleStatus
  /\ articleStatus' = "archived"
  /\ archivedDraftVer' = draftBufferVer
  /\ UNCHANGED <<articleVersion, publishedVersion, liveContentVer, draftBufferVer, inFlight>>

\* Editorial workflow: restore archived article to draft for fresh editing (never direct publish)
RestoreArchivedToDraft ==
  /\ articleStatus = "archived"
  /\ prevStatus' = articleStatus
  /\ articleStatus' = "draft"
  /\ UNCHANGED <<articleVersion, publishedVersion, liveContentVer, draftBufferVer, archivedDraftVer, inFlight>>

Next ==
  \/ \E e \in Editors :
       \/ StartAutosave(e)
       \/ SupersedeAndAbortAutosave(e)
       \/ FinishAbortedAutosave(e)
       \/ CommitAutosave(e)
       \/ RejectStaleOrArchivedAutosave(e)
  \/ SubmitForReview
  \/ PublishArticle
  \/ ArchiveArticle
  \/ RestoreArchivedToDraft

Spec == Init /\ [][Next]_vars

\* ---- Safety Invariants ----

\* Stale autosave never regresses live content behind the latest published version
NoStaleContentRegression ==
  liveContentVer >= publishedVersion

\* Published article can never revert directly to draft (must archive first)
NoDirectPublishedToDraft ==
  ~(prevStatus = "published" /\ articleStatus = "draft")

\* Archived article draft buffer is frozen until explicitly restored to draft
ArchivedNeverMutatedByAutosave ==
  (articleStatus = "archived") => (draftBufferVer <= archivedDraftVer)

\* Published version never exceeds monotonic articleVersion
MonotonicVersions ==
  /\ publishedVersion <= articleVersion
  /\ liveContentVer <= articleVersion

===============================================================================
