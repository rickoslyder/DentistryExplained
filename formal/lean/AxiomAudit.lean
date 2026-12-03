import Lean
import DentistryTables

open Lean

def standardAxioms : List Name :=
  [``propext, ``Classical.choice, ``Quot.sound]

def lcnfCompilerAxioms : List Name :=
  standardAxioms ++ [`lcProof, `lcUnreachable]

def requiredModules : List Name :=
  [`DentistryTables.Generated, `DentistryTables.Theorems]

/--
  Verifies strictly that a declaration is compiler-synthesized LCNF stage-1/stage-2 IR:
  - Must have `declName.isInternal == true`
  - Must be a `.defnInfo` with `DefinitionSafety.unsafe` AND `ReducibilityHints.opaque`
    (user-written safe defs have `.safe` and user-written defs have `.regular _`;
    furthermore `unsafe` is forbidden in Lean source by our lexer ratchet, and Lean's
    kernel prevents any theorem or safe definition from referencing `.unsafe` decls)
  - Must have an existing parent declaration in the exact same module
-/
def isCompilerStageIr (env : Environment) (declName : Name) (info : ConstantInfo) : Bool :=
  if !declName.isInternal then
    false
  else
    match info, declName with
    | .defnInfo val, .str parent "_cstage1"
    | .defnInfo val, .str parent "_cstage2" =>
        let isOpaqueHint := match val.hints with | .opaque => true | _ => false
        let isCompilerUnsafe := val.safety != .safe && reprStr val.safety == "Lean.DefinitionSafety.unsafe"
        let sameModuleParent :=
          env.constants.contains parent &&
          env.getModuleIdxFor? parent == env.getModuleIdxFor? declName
        isCompilerUnsafe && isOpaqueHint && sameModuleParent
    | _, _ => false

def isTargetPackageModule (modName : Name) : Bool :=
  modName == `DentistryTables || modName.getRoot == `DentistryTables

def runAudit : IO Unit := do
  initSearchPath (← findSysroot)
  let env ← importModules #[{ module := `DentistryTables }] {}

  -- Dynamically discover ALL loaded modules belonging to package `DentistryTables`
  let discoveredModules : Array Name :=
    env.header.moduleNames.filter isTargetPackageModule

  if discoveredModules.isEmpty then
    throw <| IO.userError "[AxiomAudit] FAIL: No DentistryTables modules loaded"

  for reqMod in requiredModules do
    if !discoveredModules.contains reqMod then
      throw <| IO.userError s!"[AxiomAudit] FAIL: Required module not loaded: {reqMod}"

  let mut targetIdxSet : Std.HashSet Nat := {}
  for modName in discoveredModules do
    match env.getModuleIdx? modName with
    | some idx => targetIdxSet := targetIdxSet.insert idx.toNat
    | none => throw <| IO.userError s!"[AxiomAudit] FAIL: Discovered module missing index: {modName}"

  let theoremsModIdx ←
    match env.getModuleIdx? `DentistryTables.Theorems with
    | some idx => pure idx.toNat
    | none => throw <| IO.userError "[AxiomAudit] FAIL: DentistryTables.Theorems not loaded"

  let mut thmCount : Nat := 0
  let mut explicitTheoremsCount : Nat := 0
  let mut defnCount : Nat := 0
  let mut opaqueCount : Nat := 0
  let mut inductCount : Nat := 0
  let mut ctorCount : Nat := 0
  let mut recCount : Nat := 0
  let mut privateDeclCount : Nat := 0
  let mut axiomDeclViolations : Array Name := #[]
  let mut forbiddenAxiomUsages : Array (Name × Name) := #[]

  -- Module-scoped audit via env.getModuleIdxFor? across ALL 7 ConstantInfo kinds
  -- (.thmInfo, .defnInfo, .opaqueInfo, .axiomInfo, .inductInfo, .ctorInfo, .recInfo)
  -- INCLUDING `_private.*` declarations (never skipping via `isInternal`).
  -- Collect target-module entries via fold (O(1) stack) before iterating in Array.
  let targetEntries : Array (Name × ConstantInfo) :=
    env.constants.map₁.fold (init := #[]) fun acc declName info =>
      match env.getModuleIdxFor? declName with
      | some idx => if targetIdxSet.contains idx.toNat then acc.push (declName, info) else acc
      | none => acc

  for (declName, info) in targetEntries do
    let isTheoremsMod := match env.getModuleIdxFor? declName with
      | some idx => idx.toNat == theoremsModIdx
      | none => false

    if isPrivateName declName then
      privateDeclCount := privateDeclCount + 1

    match info with
    | .thmInfo _ =>
        thmCount := thmCount + 1
        if isTheoremsMod && !declName.isInternal then
          explicitTheoremsCount := explicitTheoremsCount + 1
    | .defnInfo _ => defnCount := defnCount + 1
    | .opaqueInfo _ => opaqueCount := opaqueCount + 1
    | .axiomInfo _ => axiomDeclViolations := axiomDeclViolations.push declName
    | .inductInfo _ => inductCount := inductCount + 1
    | .ctorInfo _ => ctorCount := ctorCount + 1
    | .recInfo _ => recCount := recCount + 1
    | .quotInfo _ => axiomDeclViolations := axiomDeclViolations.push declName

    let allowed :=
      if isCompilerStageIr env declName info then lcnfCompilerAxioms else standardAxioms

    let (_, state) := (CollectAxioms.collect declName).run env {}
    for ax in state.axioms do
      if !allowed.contains ax then
        forbiddenAxiomUsages := forbiddenAxiomUsages.push (declName, ax)

  if !axiomDeclViolations.isEmpty then
    throw <| IO.userError s!"[AxiomAudit] FAIL: Custom axiom declarations found in target modules: {axiomDeclViolations.toList}"

  if !forbiddenAxiomUsages.isEmpty then
    let rendered := forbiddenAxiomUsages.toList.map fun (d, a) => s!"{d} uses {a}"
    throw <| IO.userError s!"[AxiomAudit] FAIL: Non-standard axioms detected: {rendered}"

  if explicitTheoremsCount < 24 then
    throw <| IO.userError s!"[AxiomAudit] FAIL: Expected >= 24 explicit theorems in DentistryTables.Theorems, audited only {explicitTheoremsCount}"

  let totalAudited := thmCount + defnCount + opaqueCount + inductCount + ctorCount + recCount
  IO.println s!"[AxiomAudit] PASS: audited {totalAudited} declarations ({explicitTheoremsCount} explicit theorems in Theorems.lean, {thmCount} total thms, {defnCount} defs, {opaqueCount} opaques, {inductCount} inducts, {ctorCount} ctors, {recCount} recs, {privateDeclCount} _private.* decls) across {discoveredModules.toList}; 0 custom/non-standard axioms."

#eval runAudit

def main : IO Unit := runAudit
