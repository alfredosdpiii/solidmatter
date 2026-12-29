namespace SolidMatter.SeatTable

/-- The three visibility worlds of Solid 2.0's reader seat (`src/core/seat.ts`). -/
inductive World where
  | Screen
  | FirstLoad
  | Hold
deriving DecidableEq, Repr

/-- Per-read posture in Solid 2.0's D-25 reader-seat model. -/
inductive ReadKind where
  | Plain
  | Latest
  | IsPending
  | Guess
deriving DecidableEq, Repr

/-- The slot or verdict outcome served by a read. -/
inductive Slot where
  | Committed
  | Staged
  | GuessSlot
  | Suspend
  | VerdictTrue
  | VerdictFalse
deriving DecidableEq, Repr

/-- Inputs to the per-read D-25 reader-seat decision function. -/
structure ReadInput where
  world : World
  kind : ReadKind
  hasCommitted : Bool
  hasStaged : Bool
  hasGuess : Bool
  isBornHeld : Bool
  flightPending : Bool
deriving DecidableEq, Repr

/-- D-25 per-read reader-seat decider (`src/core/seat.ts`).
    Returns `(chosenSlot, joinsHold)`. -/
def decideSeat (inp : ReadInput) : Slot × Bool :=
  match inp.kind with
  | .IsPending =>
    let pending := inp.flightPending || inp.hasStaged || (inp.world == .Hold)
    (if pending then .VerdictTrue else .VerdictFalse, false)
  | .Latest =>
    if inp.hasGuess then (.GuessSlot, false)
    else if inp.hasStaged then (.Staged, false)
    else if inp.flightPending && !inp.hasCommitted then (.Suspend, false)
    else if inp.hasCommitted then (.Committed, false)
    else (.Suspend, false)
  | .Guess =>
    if inp.hasGuess then (.GuessSlot, false)
    else if inp.hasStaged then (.Staged, inp.world == .Hold || inp.isBornHeld)
    else if inp.flightPending && !inp.hasCommitted then (.Suspend, inp.world == .Hold || inp.isBornHeld)
    else if inp.hasCommitted then (.Committed, false)
    else (.Suspend, inp.world == .Hold || inp.isBornHeld)
  | .Plain =>
    match inp.world with
    | .Screen =>
      if inp.hasStaged then (.Staged, true)
      else if inp.flightPending then
        if inp.hasCommitted then (.Committed, true) else (.Suspend, true)
      else if inp.hasCommitted then (.Committed, false)
      else (.Suspend, inp.isBornHeld)
    | .FirstLoad =>
      if inp.hasGuess then (.GuessSlot, false)
      else if inp.hasStaged then (.Staged, true)
      else if inp.flightPending then (.Suspend, true)
      else if inp.hasCommitted then (.Committed, false)
      else (.Suspend, true)
    | .Hold =>
      if inp.hasStaged then (.Staged, true)
      else if inp.flightPending then (.Suspend, true)
      else if inp.hasCommitted then (.Committed, inp.isBornHeld)
      else (.Suspend, true)

/-- Rule F-6: display-ahead reads (`Latest` and `IsPending`) never join a hold. -/
theorem display_ahead_never_holds (inp : ReadInput)
    (h : inp.kind = .Latest ∨ inp.kind = .IsPending) :
    (decideSeat inp).2 = false := by
  rcases h with hLatest | hPend
  · simp only [decideSeat, hLatest]
    split <;> try rfl
    split <;> try rfl
    split <;> try rfl
    split <;> rfl
  · simp [decideSeat, hPend]

/-- Pass-level D-25 evaluation: every read is decided purely by `decideSeat`,
    and the pass's monotonic hold-join bit (`D-1`) is the OR of per-read joins.
    There is no sticky pass-wide verdict flag. -/
def evalPassD25 (reads : List ReadInput) : List (Slot × Bool) × Bool :=
  let decisions := reads.map decideSeat
  let joined := decisions.foldl (fun acc d => acc || d.2) false
  (decisions, joined)

private theorem foldl_or_false (ds : List (Slot × Bool)) (hAll : ∀ d ∈ ds, d.2 = false) :
    ds.foldl (fun acc d => acc || d.2) false = false := by
  induction ds with
  | nil => rfl
  | cons d rest ih =>
    have hd : d.2 = false := hAll d (List.mem_cons_self ..)
    simp only [List.foldl_cons, hd, Bool.or_false]
    exact ih (fun x hx => hAll x (List.mem_cons_of_mem d hx))

/-- Any prefix of display-ahead (`Latest` / `IsPending`) reads leaves the D-25
    pass's hold-join state untouched (`false`), and every subsequent read gets
    the exact same `(Slot, joinsHold)` and final hold state. -/
theorem d25_display_ahead_prefix_neutral (pre rest : List ReadInput)
    (hPre : ∀ r ∈ pre, r.kind = .Latest ∨ r.kind = .IsPending) :
    (evalPassD25 (pre ++ rest)).1.drop pre.length = (evalPassD25 rest).1 ∧
    (evalPassD25 (pre ++ rest)).2 = (evalPassD25 rest).2 := by
  constructor
  · simp [evalPassD25, List.map_append]
  · simp only [evalPassD25, List.map_append, List.foldl_append]
    have hPreFalse : (pre.map decideSeat).foldl (fun acc d => acc || d.2) false = false := by
      apply foldl_or_false
      intro d hd
      rcases List.mem_map.mp hd with ⟨r, hr, rfl⟩
      exact display_ahead_never_holds r (hPre r hr)
    rw [hPreFalse]

/-- Rule D-25 pass-order independence: evaluating a sequence of reads in a pass
    using `decideSeat` gives every plain read the exact same `(Slot, joinsHold)`
    regardless of whether earlier reads in the same pass were `Latest` or `IsPending`
    (or any other prefix). -/
theorem d25_pass_order_independence (pre₁ pre₂ : List ReadInput) (plain : ReadInput)
    (_hPlain : plain.kind = .Plain) :
    let out₁ := (evalPassD25 (pre₁ ++ [plain])).1
    let out₂ := (evalPassD25 (pre₂ ++ [plain])).1
    have h₁ : pre₁.length < out₁.length := by simp [out₁, evalPassD25]
    have h₂ : pre₂.length < out₂.length := by simp [out₂, evalPassD25]
    out₁[pre₁.length]'h₁ = out₂[pre₂.length]'h₂ ∧
    out₁[pre₁.length]'h₁ = decideSeat plain := by
  simp [evalPassD25, List.map_append]

/-- Legacy pass state modeling the pre-D-25 pass-wide sticky `CONFIG_VERDICT` /
    `oldVerdictSeat()` posture (`src/core/seat.ts:1347-1410`). -/
structure LegacyPassState where
  stickyVerdict : Bool := false
  joinedHold : Bool := false
deriving DecidableEq, Repr

/-- Single-read transition under legacy pass-wide sticky `CONFIG_VERDICT`:
    - An `IsPending` or `Latest` read latches `stickyVerdict := true` for the rest
      of the pass.
    - A subsequent `Plain` read of a held staged node with a committed screen value
      is forced onto `(Slot.Committed, false)` (`SLOT_C`, `WORLD_S`) instead of
      joining the hold (`SLOT_P`, `WORLD_H`). -/
def stepLegacy (st : LegacyPassState) (inp : ReadInput) : (Slot × Bool) × LegacyPassState :=
  match inp.kind with
  | .IsPending | .Latest =>
    let d := decideSeat inp
    (d, { stickyVerdict := true, joinedHold := st.joinedHold || d.2 })
  | .Plain =>
    if st.stickyVerdict && inp.hasStaged && inp.hasCommitted then
      ((.Committed, false), st)
    else
      let d := decideSeat inp
      (d, { st with joinedHold := st.joinedHold || d.2 })
  | .Guess =>
    let d := decideSeat inp
    (d, { st with joinedHold := st.joinedHold || d.2 })

/-- Evaluate a sequence of reads under the legacy sticky-verdict model. -/
def evalPassLegacyGo (st : LegacyPassState) :
    List ReadInput → List (Slot × Bool) × LegacyPassState
  | [] => ([], st)
  | r :: rs =>
    let (d, st') := stepLegacy st r
    let (ds, stFinal) := evalPassLegacyGo st' rs
    (d :: ds, stFinal)

def evalPassLegacy (reads : List ReadInput) : List (Slot × Bool) × LegacyPassState :=
  evalPassLegacyGo {} reads

/-- Concrete witness proving that legacy pass-wide sticky `CONFIG_VERDICT` violates
    D-25 (`seat.ts:1366-1388`, `S-49`, `S-50`): an earlier `IsPending` read flips a
    subsequent `Plain` read's slot from `Staged` to `Committed` and prevents it from
    joining the hold (`true` → `false`), whereas D-25 keeps both identical. -/
theorem sticky_verdict_violates_d25 :
    ∃ (probe plain : ReadInput),
      probe.kind = .IsPending ∧
      plain.kind = .Plain ∧
      let legAlone := (evalPassLegacy [plain]).1
      let legAfter := (evalPassLegacy [probe, plain]).1
      let d25Alone := (evalPassD25 [plain]).1
      let d25After := (evalPassD25 [probe, plain]).1
      legAlone = [(.Staged, true)] ∧
      legAfter = [(.VerdictTrue, false), (.Committed, false)] ∧
      d25Alone = [(.Staged, true)] ∧
      d25After = [(.VerdictTrue, false), (.Staged, true)] ∧
      legAlone[0]? ≠ legAfter[1]? ∧
      d25Alone[0]? = d25After[1]? := by
  let probe : ReadInput := {
    world := .Hold
    kind := .IsPending
    hasCommitted := true
    hasStaged := true
    hasGuess := false
    isBornHeld := false
    flightPending := true
  }
  let plain : ReadInput := {
    world := .Hold
    kind := .Plain
    hasCommitted := true
    hasStaged := true
    hasGuess := false
    isBornHeld := false
    flightPending := false
  }
  refine ⟨probe, plain, rfl, rfl, rfl, rfl, rfl, rfl, ?_, rfl⟩
  decide

end SolidMatter.SeatTable
