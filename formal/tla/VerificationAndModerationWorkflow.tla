------------------- MODULE VerificationAndModerationWorkflow -------------------
EXTENDS Naturals

CONSTANTS
  Reviewers,
  MaxCycles,
  BugSkipLiveRoleCheck,
  BugSkipVerificationCas,
  BugSkipModerationCas

VARIABLES
  roles,
  verifStatus,
  verifCycles,
  verifCycleDecisions,
  verifAuditCount,
  lastVerifActorRole,
  inFlightVerif,
  modStatus,
  modDecisionCount,
  modAuditCount,
  lastModActorRole,
  inFlightMod

vars == <<
  roles,
  verifStatus,
  verifCycles,
  verifCycleDecisions,
  verifAuditCount,
  lastVerifActorRole,
  inFlightVerif,
  modStatus,
  modDecisionCount,
  modAuditCount,
  lastModActorRole,
  inFlightMod
>>

Roles == {"admin", "moderator", "patient"}
ActorRoles == {"none", "admin", "moderator", "patient"}
VerifStatuses == {"pending", "verified", "rejected", "expired"}
ModStatuses == {"pending", "in_review", "approved", "rejected", "escalated"}

TypeOK ==
  /\ roles \in [Reviewers -> Roles]
  /\ verifStatus \in VerifStatuses
  /\ verifCycles \in 0..MaxCycles
  /\ verifCycleDecisions \in 0..2
  /\ verifAuditCount \in 0..(MaxCycles + 2)
  /\ lastVerifActorRole \in ActorRoles
  /\ inFlightVerif \in [Reviewers -> [active: BOOLEAN, snapRole: Roles]]
  /\ modStatus \in ModStatuses
  /\ modDecisionCount \in 0..2
  /\ modAuditCount \in 0..2
  /\ lastModActorRole \in ActorRoles
  /\ inFlightMod \in [Reviewers -> [active: BOOLEAN, snapRole: Roles]]

Init ==
  /\ roles = [r \in Reviewers |-> "admin"]
  /\ verifStatus = "pending"
  /\ verifCycles = 0
  /\ verifCycleDecisions = 0
  /\ verifAuditCount = 0
  /\ lastVerifActorRole = "none"
  /\ inFlightVerif = [r \in Reviewers |-> [active |-> FALSE, snapRole |-> "patient"]]
  /\ modStatus = "pending"
  /\ modDecisionCount = 0
  /\ modAuditCount = 0
  /\ lastModActorRole = "none"
  /\ inFlightMod = [r \in Reviewers |-> [active |-> FALSE, snapRole |-> "patient"]]

\* ---- Role lifecycle transitions (concurrent with in-flight reviews) ----
\* Mirrors lib/state/rbac.ts canGrantRole: only an admin can change another user's role,
\* and no admin can self-demote (preserving AtLeastOneAdmin in every reachable state).

DemoteToModerator(r) ==
  /\ roles[r] = "admin"
  /\ \E actor \in Reviewers : actor # r /\ roles[actor] = "admin"
  /\ roles' = [roles EXCEPT ![r] = "moderator"]
  /\ UNCHANGED <<verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

RevokeToPatient(r) ==
  /\ roles[r] \in {"admin", "moderator"}
  /\ \E actor \in Reviewers : actor # r /\ roles[actor] = "admin"
  /\ roles' = [roles EXCEPT ![r] = "patient"]
  /\ UNCHANGED <<verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

PromoteToAdmin(r) ==
  /\ roles[r] \in {"moderator", "patient"}
  /\ \E actor \in Reviewers : actor # r /\ roles[actor] = "admin"
  /\ roles' = [roles EXCEPT ![r] = "admin"]
  /\ UNCHANGED <<verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

\* ---- Professional GDC Verification Review Workflow ----

OpenVerifReview(r) ==
  /\ ~inFlightVerif[r].active
  /\ verifStatus = "pending"
  /\ roles[r] = "admin"
  /\ inFlightVerif' = [inFlightVerif EXCEPT ![r] = [active |-> TRUE, snapRole |-> roles[r]]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

CommitVerifReview(r, decision) ==
  /\ decision \in {"verified", "rejected"}
  /\ inFlightVerif[r].active
  /\ verifCycleDecisions < 2
  /\ verifAuditCount < MaxCycles + 2
  /\ (BugSkipLiveRoleCheck \/ roles[r] = "admin")
  /\ (BugSkipVerificationCas \/ verifStatus = "pending")
  /\ verifStatus' = decision
  /\ verifCycleDecisions' = verifCycleDecisions + 1
  /\ verifAuditCount' = verifAuditCount + 1
  /\ lastVerifActorRole' = roles[r]
  /\ inFlightVerif' = [inFlightVerif EXCEPT ![r] = [active |-> FALSE, snapRole |-> "patient"]]
  /\ UNCHANGED <<roles, verifCycles, modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

RejectVerifReview(r) ==
  /\ inFlightVerif[r].active
  /\ (roles[r] # "admin" \/ verifStatus # "pending")
  /\ inFlightVerif' = [inFlightVerif EXCEPT ![r] = [active |-> FALSE, snapRole |-> "patient"]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

ExpireVerification ==
  /\ verifStatus = "verified"
  /\ verifStatus' = "expired"
  /\ UNCHANGED <<roles, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

ResubmitVerification ==
  /\ verifStatus \in {"rejected", "expired"}
  /\ verifCycles < MaxCycles
  /\ verifStatus' = "pending"
  /\ verifCycles' = verifCycles + 1
  /\ verifCycleDecisions' = 0
  /\ UNCHANGED <<roles, verifAuditCount, lastVerifActorRole, inFlightVerif,
                 modStatus, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

\* ---- Comment Moderation Queue Workflow ----

ClaimModItem(r) ==
  /\ modStatus = "pending"
  /\ roles[r] \in {"admin", "moderator"}
  /\ modStatus' = "in_review"
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modDecisionCount, modAuditCount, lastModActorRole, inFlightMod>>

OpenModReview(r) ==
  /\ ~inFlightMod[r].active
  /\ modStatus \in {"pending", "in_review", "escalated"}
  /\ roles[r] \in {"admin", "moderator"}
  /\ inFlightMod' = [inFlightMod EXCEPT ![r] = [active |-> TRUE, snapRole |-> roles[r]]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole>>

EscalateModItem(r) ==
  /\ inFlightMod[r].active
  /\ modStatus \in {"pending", "in_review"}
  /\ roles[r] \in {"admin", "moderator"}
  /\ modStatus' = "escalated"
  /\ inFlightMod' = [inFlightMod EXCEPT ![r] = [active |-> FALSE, snapRole |-> "patient"]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modDecisionCount, modAuditCount, lastModActorRole>>

CommitModDecision(r, decision) ==
  /\ decision \in {"approved", "rejected"}
  /\ inFlightMod[r].active
  /\ modDecisionCount < 2
  /\ modAuditCount < 2
  /\ (BugSkipLiveRoleCheck \/ roles[r] \in {"admin", "moderator"})
  /\ (BugSkipModerationCas \/ modStatus \in {"pending", "in_review", "escalated"})
  /\ modStatus' = decision
  /\ modDecisionCount' = modDecisionCount + 1
  /\ modAuditCount' = modAuditCount + 1
  /\ lastModActorRole' = roles[r]
  /\ inFlightMod' = [inFlightMod EXCEPT ![r] = [active |-> FALSE, snapRole |-> "patient"]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif>>

RejectModReview(r) ==
  /\ inFlightMod[r].active
  /\ (roles[r] \notin {"admin", "moderator"} \/ modStatus \in {"approved", "rejected"})
  /\ inFlightMod' = [inFlightMod EXCEPT ![r] = [active |-> FALSE, snapRole |-> "patient"]]
  /\ UNCHANGED <<roles, verifStatus, verifCycles, verifCycleDecisions, verifAuditCount, lastVerifActorRole,
                 inFlightVerif, modStatus, modDecisionCount, modAuditCount, lastModActorRole>>

Next ==
  \/ \E r \in Reviewers :
       \/ DemoteToModerator(r)
       \/ RevokeToPatient(r)
       \/ PromoteToAdmin(r)
       \/ OpenVerifReview(r)
       \/ \E d \in {"verified", "rejected"} : CommitVerifReview(r, d)
       \/ RejectVerifReview(r)
       \/ ClaimModItem(r)
       \/ OpenModReview(r)
       \/ EscalateModItem(r)
       \/ \E d \in {"approved", "rejected"} : CommitModDecision(r, d)
       \/ RejectModReview(r)
  \/ ExpireVerification
  \/ ResubmitVerification

Spec == Init /\ [][Next]_vars

\* ---- Safety Invariants ----

\* Non-self-demotion guarantees the system never loses its last admin
AtLeastOneAdmin ==
  \E r \in Reviewers : roles[r] = "admin"

\* Only a currently-authorized role may commit a verification or moderation decision
AuthorizedCommitRolesOnly ==
  /\ lastVerifActorRole \in {"none", "admin"}
  /\ lastModActorRole \in {"none", "admin", "moderator"}

\* Atomic CAS guarantees at most one decision per verification review cycle
SingleDecisionPerVerificationCycle ==
  verifCycleDecisions <= 1

\* Atomic CAS guarantees at most one terminal decision per moderation queue item
SingleDecisionPerModerationItem ==
  modDecisionCount <= 1

\* Every terminal decision leaves an audit trail record
TerminalDecisionsAudited ==
  /\ (verifStatus \in {"verified", "rejected"}) => (verifAuditCount >= 1)
  /\ (modStatus \in {"approved", "rejected"}) => (modAuditCount >= 1)

================================================================================
