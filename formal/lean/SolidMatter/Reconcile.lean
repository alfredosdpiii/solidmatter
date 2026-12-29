namespace SolidMatter.Reconcile

abbrev Ref := Nat
abbrev Key := Nat
abbrev Val := Nat

/-- Immutable-input store state (`docs/rules-mining/FINDINGS.md`, `store/store.ts:2005`):
    - `raw` (`t.v`): the original source object reference (never mutated in Solid 2.0).
    - `backing` (`t.sv`): the current backing reference, privatized on a flushed write.
    - `view`: the live key-value projection visible through the store proxy.
    - `txAdds`: keys absent before the active optimistic transaction that it touched.
    - `txDels`: `(key, priorVal)` pairs present before the active optimistic transaction
      that were deleted or overwritten. -/
structure StoreState where
  raw : Ref
  backing : Ref
  view : Key → Option Val
  txAdds : List Key := []
  txDels : List (Key × Val) := []

/-- Construct a fresh store wrapping immutable source `r`. -/
def initStore (content : Ref → Key → Option Val) (r : Ref) : StoreState :=
  { raw := r, backing := r, view := content r, txAdds := [], txDels := [] }

/-- Backing invariant: whenever `backing = raw`, the live view agrees with the
    immutable source `content raw`. -/
def BackingInvariant (content : Ref → Key → Option Val) (s : StoreState) : Prop :=
  s.backing = s.raw → ∀ k, s.view k = content s.raw k

/-- A flushed setter write updates `view` at `k` and privatizes `backing` to a fresh
    reference `privBacking`, leaving `raw` untouched (Solid 2.0 never mutates sources). -/
def flushedWrite (s : StoreState) (k : Key) (v : Option Val) (privBacking : Ref) : StoreState :=
  { s with
    backing := privBacking
    view := fun k' => if k' == k then v else s.view k' }

/-- Buggy `FINDING-1` reconcile: early-returns when `incoming == s.raw`, ignoring
    whether a flushed write diverged `view` and privatized `backing`. -/
def reconcileRawSkip (content : Ref → Key → Option Val) (s : StoreState) (incoming : Ref) :
    StoreState :=
  if incoming == s.raw then s
  else { s with raw := incoming, backing := incoming, view := content incoming }

/-- Fixed `store.ts:2005` reconcile (`next === t.v && t.sv === next`): early-returns
    only when `incoming` matches BOTH `raw` and the current `backing`. -/
def reconcileBackingSkip (content : Ref → Key → Option Val) (s : StoreState) (incoming : Ref) :
    StoreState :=
  if incoming == s.raw && incoming == s.backing then s
  else { s with raw := incoming, backing := incoming, view := content incoming }

theorem initStore_backing_invariant (content : Ref → Key → Option Val) (r : Ref) :
    BackingInvariant content (initStore content r) := by
  intro _ k
  rfl

theorem flushedWrite_preserves_backing_invariant (content : Ref → Key → Option Val)
    (s : StoreState) (k : Key) (v : Option Val) (privBacking : Ref)
    (hPriv : privBacking ≠ s.raw) :
    BackingInvariant content (flushedWrite s k v privBacking) := by
  intro hEq
  exact absurd hEq hPriv

theorem reconcileBackingSkip_preserves_backing_invariant (content : Ref → Key → Option Val)
    (s : StoreState) (incoming : Ref) (hInv : BackingInvariant content s) :
    BackingInvariant content (reconcileBackingSkip content s incoming) := by
  unfold reconcileBackingSkip
  split
  · exact hInv
  · intro _ k
    rfl

/-- Concrete `FINDING-1` witness: after a flushed write updates row `0` from `1` to `50`
    and privatizes `backing`, re-sending the original `raw` reference causes
    `reconcileRawSkip` to skip the diff and leave `view 0 = some 50 ≠ some 1`. -/
theorem finding1_raw_skip_unsound :
    ∃ (content : Ref → Key → Option Val) (r priv : Ref) (k : Key) (vNew : Val),
      priv ≠ r ∧
      let s0 := initStore content r
      let s1 := flushedWrite s0 k (some vNew) priv
      let sRaw := reconcileRawSkip content s1 r
      let sFix := reconcileBackingSkip content s1 r
      sRaw.view k ≠ content r k ∧
      sFix.view k = content r k := by
  let content : Ref → Key → Option Val := fun r k =>
    if r == 0 && k == 0 then some 1 else none
  refine ⟨content, 0, 1, 0, 50, by decide, ?_, ?_⟩
  · simp [initStore, flushedWrite, reconcileRawSkip, content]
  · simp [initStore, flushedWrite, reconcileBackingSkip, content]

/-- Unbounded `FINDING-1` soundness theorem: whenever the backing invariant
    (`backing = raw → view = content raw`) holds, `reconcileBackingSkip` ALWAYS
    produces a view equal to `content incoming` for every key `k`. -/
theorem finding1_backing_skip_sound (content : Ref → Key → Option Val)
    (s : StoreState) (incoming : Ref)
    (hInv : BackingInvariant content s) :
    ∀ k, (reconcileBackingSkip content s incoming).view k = content incoming k := by
  intro k
  unfold reconcileBackingSkip
  by_cases hCond : (incoming == s.raw && incoming == s.backing) = true
  · simp only [hCond, ↓reduceIte]
    have hBoth := Bool.and_eq_true_iff.mp hCond
    have hRaw : incoming = s.raw := eq_of_beq hBoth.1
    have hBack : incoming = s.backing := eq_of_beq hBoth.2
    have hBackRaw : s.backing = s.raw := hBack.symm.trans hRaw
    rw [hInv hBackRaw k, hRaw]
  · simp [hCond]

-- ─── FINDING-2: Per-transaction key-set diff & exact optimistic rollback ───

/-- In-window optimistic store operation: add/overwrite a key or delete a key. -/
inductive TxOp where
  | put (k : Key) (v : Val)
  | del (k : Key)
deriving DecidableEq, Repr

/-- Look up the first recorded pre-transaction value for key `k` in `txDels`. -/
def lookupKey (xs : List (Key × Val)) (k : Key) : Option Val :=
  match xs with
  | [] => none
  | (k', v) :: rest => if k' == k then some v else lookupKey rest k

/-- Record the pre-transaction state of `k` the first time a transaction touches it. -/
def recordFirstTouch (s : StoreState) (k : Key) : List Key × List (Key × Val) :=
  if k ∈ s.txAdds || (lookupKey s.txDels k).isSome then
    (s.txAdds, s.txDels)
  else
    match s.view k with
    | none => (k :: s.txAdds, s.txDels)
    | some oldV => (s.txAdds, (k, oldV) :: s.txDels)

/-- Update key `k` to `newVal` inside an optimistic transaction, recording its
    pre-transaction membership on first touch. -/
def applyKeyWrite (s : StoreState) (k : Key) (newVal : Option Val) : StoreState :=
  let (adds, dels) := recordFirstTouch s k
  { s with
    view := fun k' => if k' == k then newVal else s.view k'
    txAdds := adds
    txDels := dels }

/-- Apply one in-window optimistic operation, recording key-set membership deltas. -/
def applyTxOp (s : StoreState) (op : TxOp) : StoreState :=
  match op with
  | .put k v => applyKeyWrite s k (some v)
  | .del k => applyKeyWrite s k none

/-- Apply an entire sequence of in-window optimistic adds, updates, and deletes. -/
def applyTx (s : StoreState) (tx : List TxOp) : StoreState :=
  tx.foldl applyTxOp s

/-- Roll back an optimistic transaction using both `txAdds` (removing added keys)
    and `txDels` (restoring deleted/overwritten keys). -/
def rollback (s : StoreState) : StoreState :=
  { s with
    view := fun k =>
      if k ∈ s.txAdds then none
      else match lookupKey s.txDels k with
           | some oldV => some oldV
           | none => s.view k
    txAdds := []
    txDels := [] }

/-- Exact invariant linking an in-progress optimistic state to its pre-tx baseline `base`. -/
def TxDiffInv (base : Key → Option Val) (s : StoreState) : Prop :=
  (∀ k, k ∈ s.txAdds → base k = none) ∧
  (∀ k oldV, lookupKey s.txDels k = some oldV → base k = some oldV) ∧
  (∀ k, k ∉ s.txAdds → lookupKey s.txDels k = none → s.view k = base k)

private theorem txDiffInv_init (s : StoreState) (hAdds : s.txAdds = []) (hDels : s.txDels = []) :
    TxDiffInv s.view s := by
  refine ⟨?_, ?_, ?_⟩
  · intro k hk; rw [hAdds] at hk; simp at hk
  · intro k oldV hlk; rw [hDels] at hlk; simp [lookupKey] at hlk
  · intro _ _ _; rfl

private theorem lookupKey_cons_eq (k : Key) (v : Val) (xs : List (Key × Val)) :
    lookupKey ((k, v) :: xs) k = some v := by
  simp [lookupKey]

private theorem lookupKey_cons_ne {k k' : Key} (hne : k' ≠ k) (v : Val) (xs : List (Key × Val)) :
    lookupKey ((k', v) :: xs) k = lookupKey xs k := by
  have hbeq : (k' == k) = false := beq_false_of_ne hne
  simp [lookupKey, hbeq]

private theorem applyKeyWrite_preserves_inv (base : Key → Option Val) (s : StoreState)
    (k : Key) (newVal : Option Val) (hInv : TxDiffInv base s) :
    TxDiffInv base (applyKeyWrite s k newVal) := by
  rcases hInv with ⟨hAdds, hDels, hUntouched⟩
  simp only [applyKeyWrite, recordFirstTouch]
  by_cases hTracked : (decide (k ∈ s.txAdds) || (lookupKey s.txDels k).isSome) = true
  · simp only [hTracked, ↓reduceIte]
    refine ⟨hAdds, hDels, ?_⟩
    intro k' hk'Add hk'Del
    have hne : k' ≠ k := by
      intro hEq
      subst hEq
      rcases Bool.or_eq_true_iff.mp hTracked with hIn | hSome
      · exact hk'Add (of_decide_eq_true hIn)
      · rw [hk'Del] at hSome; simp at hSome
    have hbeq : (k' == k) = false := beq_false_of_ne hne
    simp only [hbeq, Bool.false_eq_true, ↓reduceIte]
    exact hUntouched k' hk'Add hk'Del
  · simp only [hTracked, Bool.false_eq_true, ↓reduceIte]
    have hNotAdd : k ∉ s.txAdds := by
      intro hIn
      have : (decide (k ∈ s.txAdds) || (lookupKey s.txDels k).isSome) = true := by
        simp [hIn]
      exact hTracked this
    have hNotDel : lookupKey s.txDels k = none := by
      cases hlk : lookupKey s.txDels k with
      | none => rfl
      | some oldV =>
        have : (decide (k ∈ s.txAdds) || (lookupKey s.txDels k).isSome) = true := by
          simp [hlk]
        exact absurd this hTracked
    have hBaseEq : s.view k = base k := hUntouched k hNotAdd hNotDel
    cases hView : s.view k with
    | none =>
      simp only
      refine ⟨?_, hDels, ?_⟩
      · intro k' hk'
        rcases List.mem_cons.mp hk' with rfl | hmem
        · exact hBaseEq.symm.trans hView
        · exact hAdds k' hmem
      · intro k' hk'Add hk'Del
        have hne : k' ≠ k := fun hEq => hk'Add (hEq ▸ List.mem_cons_self ..)
        have hNotOld : k' ∉ s.txAdds := fun hmem => hk'Add (List.mem_cons_of_mem k hmem)
        have hbeq : (k' == k) = false := beq_false_of_ne hne
        simp only [hbeq, Bool.false_eq_true, ↓reduceIte]
        exact hUntouched k' hNotOld hk'Del
    | some oldV =>
      simp only
      refine ⟨hAdds, ?_, ?_⟩
      · intro k' v' hlk
        by_cases hEq : k = k'
        · subst hEq
          rw [lookupKey_cons_eq] at hlk
          cases hlk
          exact hBaseEq.symm.trans hView
        · rw [lookupKey_cons_ne hEq] at hlk
          exact hDels k' v' hlk
      · intro k' hk'Add hk'Del
        have hne : k' ≠ k := by
          intro hEq
          subst hEq
          rw [lookupKey_cons_eq] at hk'Del
          cases hk'Del
        rw [lookupKey_cons_ne hne.symm] at hk'Del
        have hbeq : (k' == k) = false := beq_false_of_ne hne
        simp only [hbeq, Bool.false_eq_true, ↓reduceIte]
        exact hUntouched k' hk'Add hk'Del

private theorem applyTxOp_preserves_inv (base : Key → Option Val) (s : StoreState)
    (op : TxOp) (hInv : TxDiffInv base s) :
    TxDiffInv base (applyTxOp s op) := by
  cases op with
  | put k v => exact applyKeyWrite_preserves_inv base s k (some v) hInv
  | del k => exact applyKeyWrite_preserves_inv base s k none hInv

private theorem applyTx_preserves_inv (base : Key → Option Val) (tx : List TxOp)
    (s : StoreState) (hInv : TxDiffInv base s) :
    TxDiffInv base (applyTx s tx) := by
  induction tx generalizing s with
  | nil => exact hInv
  | cons op ops ih => exact ih (applyTxOp s op) (applyTxOp_preserves_inv base s op hInv)

/-- Unbounded `FINDING-2` theorem: rolling back an arbitrary in-window optimistic
    transaction (adding, updating, and deleting arbitrarily many keys) restores exact
    key membership and values for every key `k`. -/
theorem finding2_keyset_rollback_exact (s : StoreState) (tx : List TxOp)
    (hAdds : s.txAdds = []) (hDels : s.txDels = []) :
    ∀ k, (rollback (applyTx s tx)).view k = s.view k := by
  have hInv : TxDiffInv s.view (applyTx s tx) :=
    applyTx_preserves_inv s.view tx s (txDiffInv_init s hAdds hDels)
  rcases hInv with ⟨hTxAdds, hTxDels, hUntouched⟩
  intro k
  simp only [rollback]
  by_cases hInAdd : k ∈ (applyTx s tx).txAdds
  · simp only [hInAdd, ↓reduceIte]
    exact (hTxAdds k hInAdd).symm
  · simp only [hInAdd, ↓reduceIte]
    cases hlk : lookupKey (applyTx s tx).txDels k with
    | some oldV =>
      exact (hTxDels k oldV hlk).symm
    | none =>
      exact hUntouched k hInAdd hlk

/-- Buggy `FINDING-2` rollback that only reverts `txDels` and drops `txAdds`:
    proves by concrete witness that an in-window key addition leaks after settle. -/
def rollbackDelsOnly (s : StoreState) : StoreState :=
  { s with
    view := fun k =>
      match lookupKey s.txDels k with
      | some oldV => some oldV
      | none => s.view k
    txAdds := []
    txDels := [] }

theorem finding2_dels_only_leaks_added_key :
    ∃ (s : StoreState) (tx : List TxOp) (k : Key),
      s.txAdds = [] ∧ s.txDels = [] ∧
      s.view k = none ∧
      (rollbackDelsOnly (applyTx s tx)).view k ≠ s.view k ∧
      (rollback (applyTx s tx)).view k = s.view k := by
  let s : StoreState := { raw := 0, backing := 0, view := fun _ => none }
  let tx : List TxOp := [.put 7 99]
  refine ⟨s, tx, 7, rfl, rfl, rfl, ?_, ?_⟩
  · simp [s, tx, applyTx, applyTxOp, applyKeyWrite, recordFirstTouch, rollbackDelsOnly, lookupKey]
  · exact finding2_keyset_rollback_exact s tx rfl rfl 7

end SolidMatter.Reconcile
