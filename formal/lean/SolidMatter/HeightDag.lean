namespace SolidMatter.HeightDag

/-- A finite reactive dependency graph equipped with Solid's topological `_height`
    invariant (`core/heap.ts` & `core/scheduler.ts`): every dependency edge
    `u → v` strictly increases `height`. -/
structure ReactiveDag where
  nodes : List Nat
  edges : Nat → List Nat
  height : Nat → Nat
  height_inv : ∀ u v, v ∈ edges u → height u < height v

/-- Non-empty directed reachability (`≥ 1` edge steps) in a dependency graph. -/
inductive ReachPlus (edges : Nat → List Nat) : Nat → Nat → Prop where
  | step {u v : Nat} : v ∈ edges u → ReachPlus edges u v
  | trans {u v w : Nat} : v ∈ edges u → ReachPlus edges v w → ReachPlus edges u w

/-- Strict height monotonicity propagates across arbitrary non-empty paths. -/
theorem reach_height_lt (g : ReactiveDag) {u v : Nat} (h : ReachPlus g.edges u v) :
    g.height u < g.height v := by
  induction h with
  | step hEdge => exact g.height_inv _ _ hEdge
  | trans hEdge _ ih => exact Nat.lt_trans (g.height_inv _ _ hEdge) ih

/-- No node in a height-invariant reactive DAG can reach itself in `≥ 1` steps. -/
theorem height_dag_acyclic (g : ReactiveDag) (u : Nat) : ¬ ReachPlus g.edges u u := by
  intro hCycle
  exact Nat.lt_irrefl (g.height u) (reach_height_lt g hCycle)

/-- Ascending-height ordering predicate for a propagation wave. -/
def SortedByHeight (height : Nat → Nat) (wave : List Nat) : Prop :=
  wave.Pairwise (fun a b => height a ≤ height b)

private theorem pairwise_getElem {α : Type} {R : α → α → Prop} {l : List α}
    (hp : l.Pairwise R) :
    ∀ (i j : Nat) (hi : i < l.length) (hj : j < l.length), i < j → R l[i] l[j] := by
  induction hp with
  | nil =>
    intro i _ hi
    exact absurd hi (Nat.not_lt_zero i)
  | @cons a as ha _ ih =>
    intro i j hi hj hij
    cases i with
    | zero =>
      cases j with
      | zero => exact absurd hij (Nat.lt_irrefl 0)
      | succ j' =>
        simp only [List.getElem_cons_zero, List.getElem_cons_succ]
        exact ha _ (List.getElem_mem (Nat.lt_of_succ_lt_succ hj))
    | succ i' =>
      cases j with
      | zero => exact absurd hij (Nat.not_lt_zero _)
      | succ j' =>
        simp only [List.getElem_cons_succ]
        exact ih i' j' (Nat.lt_of_succ_lt_succ hi) (Nat.lt_of_succ_lt_succ hj)
          (Nat.lt_of_succ_lt_succ hij)

private theorem nodup_getElem_inj {l : List Nat} (hnd : l.Nodup)
    {i j : Nat} (hi : i < l.length) (hj : j < l.length) (heq : l[i] = l[j]) : i = j := by
  rcases Nat.lt_trichotomy i j with hlt | heqij | hgt
  · exact absurd heq (pairwise_getElem hnd i j hi hj hlt)
  · exact heqij
  · exact absurd heq.symm (pairwise_getElem hnd j i hj hi hgt)

private theorem nodup_count_le_one {l : List Nat} (hnd : l.Nodup) (x : Nat) :
    l.count x ≤ 1 := by
  induction hnd with
  | nil => simp
  | @cons a as ha _ ih =>
    rw [List.count_cons]
    by_cases hax : a == x
    · have hEq : a = x := eq_of_beq hax
      subst hEq
      have hNotMem : a ∉ as := fun hmem => ha a hmem rfl
      have hZero : as.count a = 0 := List.count_eq_zero.mpr hNotMem
      simp [hZero]
    · simp [hax]
      exact ih

/-- Evaluating a deduplicated wave sorted by ascending `height` is glitch-free:
    1. Every dependency `u` feeding `v` (`v ∈ g.edges u`) in the wave is evaluated
       strictly before `v` (`i < j`).
    2. Every node in the wave is evaluated at most once (distinct indices hold
       distinct nodes, and each node has multiplicity `≤ 1`). -/
theorem sorted_eval_glitch_free (g : ReactiveDag) (wave : List Nat)
    (hNodup : wave.Nodup) (hSorted : SortedByHeight g.height wave) :
    (∀ u v, v ∈ g.edges u →
      ∀ (i j : Nat) (hi : i < wave.length) (hj : j < wave.length),
        wave[i] = u → wave[j] = v → i < j) ∧
    (∀ (i j : Nat) (hi : i < wave.length) (hj : j < wave.length),
      wave[i] = wave[j] → i = j) ∧
    (∀ x, wave.count x ≤ 1) := by
  refine ⟨?_, ?_, ?_⟩
  · intro u v hEdge i j hi hj hu hv
    have hlt : g.height u < g.height v := g.height_inv u v hEdge
    rcases Nat.lt_trichotomy i j with hij | hij | hji
    · exact hij
    · subst hij
      have huv : u = v := hu.symm.trans hv
      subst huv
      exact absurd hlt (Nat.lt_irrefl _)
    · have hle : g.height wave[j] ≤ g.height wave[i] :=
        pairwise_getElem hSorted j i hj hi hji
      rw [hu, hv] at hle
      exact absurd (Nat.lt_of_lt_of_le hlt hle) (Nat.lt_irrefl _)
  · intro i j hi hj heq
    exact nodup_getElem_inj hNodup hi hj heq
  · intro x
    exact nodup_count_le_one hNodup x

/-- Transitive corollary: any upstream ancestor `u` reaching `v` in `≥ 1` steps is
    evaluated strictly before `v` in an ascending-height wave. -/
theorem sorted_eval_glitch_free_trans (g : ReactiveDag) (wave : List Nat)
    (hSorted : SortedByHeight g.height wave) {u v : Nat} (hReach : ReachPlus g.edges u v)
    {i j : Nat} (hi : i < wave.length) (hj : j < wave.length)
    (hu : wave[i] = u) (hv : wave[j] = v) : i < j := by
  have hlt : g.height u < g.height v := reach_height_lt g hReach
  rcases Nat.lt_trichotomy i j with hij | hij | hji
  · exact hij
  · subst hij
    have huv : u = v := hu.symm.trans hv
    subst huv
    exact absurd hlt (Nat.lt_irrefl _)
  · have hle : g.height wave[j] ≤ g.height wave[i] :=
      pairwise_getElem hSorted j i hj hi hji
    rw [hu, hv] at hle
    exact absurd (Nat.lt_of_lt_of_le hlt hle) (Nat.lt_irrefl _)

/-- Insert a node into a deduplicated ascending-height schedule (modeling `core/heap.ts`
    bucket insertion with `REACTIVE_IN_HEAP` deduplication). -/
def insertByHeight (height : Nat → Nat) (x : Nat) : List Nat → List Nat
  | [] => [x]
  | y :: ys =>
    if x = y then y :: ys
    else if height x ≤ height y then x :: (y :: ys).erase x
    else y :: insertByHeight height x ys

/-- Schedule a dirty list into a deduplicated ascending-height propagation wave. -/
def scheduleWave (height : Nat → Nat) : List Nat → List Nat
  | [] => []
  | x :: xs => insertByHeight height x (scheduleWave height xs)

private theorem mem_erase_of_ne {x y : Nat} {l : List Nat} (hne : x ≠ y) :
    x ∈ l.erase y ↔ x ∈ l := by
  induction l with
  | nil => simp
  | cons a as ih =>
    simp only [List.erase_cons]
    by_cases hay : a == y
    · have haEq : a = y := eq_of_beq hay
      subst haEq
      simp [hne]
    · simp [hay, ih]

private theorem not_mem_erase_of_nodup {x : Nat} {l : List Nat} (hnd : l.Nodup) :
    x ∉ l.erase x := by
  induction hnd with
  | nil => simp
  | @cons a as ha _ ih =>
    simp only [List.erase_cons]
    by_cases hax : a == x
    · have haEq : a = x := eq_of_beq hax
      subst haEq
      simp only [beq_self_eq_true, ↓reduceIte]
      exact fun hmem => ha a hmem rfl
    · have hne : x ≠ a := fun h => hax (by simp [h])
      simp [hax, hne, ih]

private theorem pairwise_erase {α : Type} [BEq α] [LawfulBEq α] {R : α → α → Prop}
    {l : List α} (hp : l.Pairwise R) (x : α) : (l.erase x).Pairwise R := by
  induction hp with
  | nil => simp
  | @cons a as ha _ ih =>
    simp only [List.erase_cons]
    by_cases hax : a == x
    · simp [hax]
      exact ‹as.Pairwise R›
    · simp only [hax, Bool.false_eq_true, ↓reduceIte, List.pairwise_cons]
      refine ⟨?_, ih⟩
      intro b hb
      exact ha b (List.mem_of_mem_erase hb)

private theorem mem_insertByHeight {height : Nat → Nat} {x z : Nat} {l : List Nat} :
    z ∈ insertByHeight height x l ↔ z = x ∨ z ∈ l := by
  induction l with
  | nil => simp [insertByHeight]
  | cons y ys ih =>
    simp only [insertByHeight]
    by_cases hxy : x = y
    · subst hxy
      simp only [↓reduceIte, List.mem_cons]
      constructor
      · intro h; exact Or.inr h
      · rintro (rfl | h)
        · exact Or.inl rfl
        · exact h
    · simp only [hxy, ↓reduceIte]
      by_cases hle : height x ≤ height y
      · simp only [hle, ↓reduceIte, List.mem_cons]
        by_cases hzx : z = x
        · subst hzx; simp
        · simp [hzx, mem_erase_of_ne hzx]
      · simp only [hle, ↓reduceIte, List.mem_cons, ih]
        constructor
        · rintro (rfl | rfl | h)
          · exact Or.inr (Or.inl rfl)
          · exact Or.inl rfl
          · exact Or.inr (Or.inr h)
        · rintro (rfl | rfl | h)
          · exact Or.inr (Or.inl rfl)
          · exact Or.inl rfl
          · exact Or.inr (Or.inr h)

private theorem insertByHeight_nodup {height : Nat → Nat} {x : Nat} {l : List Nat}
    (hnd : l.Nodup) : (insertByHeight height x l).Nodup := by
  induction hnd with
  | nil => simp [insertByHeight]
  | @cons y ys hy hys ih =>
    simp only [insertByHeight]
    by_cases hxy : x = y
    · subst hxy
      simp only [↓reduceIte]
      exact List.pairwise_cons.mpr ⟨hy, hys⟩
    · simp only [hxy, ↓reduceIte]
      by_cases hle : height x ≤ height y
      · simp only [hle, ↓reduceIte]
        have hndCons : (y :: ys).Nodup := List.pairwise_cons.mpr ⟨hy, hys⟩
        rw [List.nodup_cons]
        exact ⟨not_mem_erase_of_nodup hndCons, pairwise_erase hndCons x⟩
      · simp only [hle, ↓reduceIte]
        rw [List.nodup_cons]
        refine ⟨?_, ih⟩
        intro hmem
        rw [mem_insertByHeight] at hmem
        rcases hmem with rfl | hyys
        · exact hxy rfl
        · exact hy y hyys rfl

private theorem insertByHeight_sorted {height : Nat → Nat} {x : Nat} {l : List Nat}
    (hs : SortedByHeight height l) : SortedByHeight height (insertByHeight height x l) := by
  induction hs with
  | nil => simp [SortedByHeight, insertByHeight]
  | @cons y ys hy hys ih =>
    simp only [insertByHeight]
    by_cases hxy : x = y
    · subst hxy
      simp only [↓reduceIte]
      exact List.pairwise_cons.mpr ⟨hy, hys⟩
    · simp only [hxy, ↓reduceIte]
      by_cases hle : height x ≤ height y
      · simp only [hle, ↓reduceIte]
        have hsCons : SortedByHeight height (y :: ys) := List.pairwise_cons.mpr ⟨hy, hys⟩
        rw [SortedByHeight, List.pairwise_cons]
        refine ⟨?_, pairwise_erase hsCons x⟩
        intro z hz
        have hzMem : z ∈ y :: ys := List.mem_of_mem_erase hz
        rcases List.mem_cons.mp hzMem with rfl | hzys
        · exact hle
        · exact Nat.le_trans hle (hy z hzys)
      · simp only [hle, ↓reduceIte]
        have hlt : height y ≤ height x := Nat.le_of_lt (Nat.lt_of_not_ge hle)
        rw [SortedByHeight, List.pairwise_cons]
        refine ⟨?_, ih⟩
        intro z hz
        rw [mem_insertByHeight] at hz
        rcases hz with rfl | hzys
        · exact hlt
        · exact hy z hzys

theorem scheduleWave_nodup (height : Nat → Nat) (dirty : List Nat) :
    (scheduleWave height dirty).Nodup := by
  induction dirty with
  | nil => simp [scheduleWave]
  | cons x xs ih => exact insertByHeight_nodup ih

theorem scheduleWave_sorted (height : Nat → Nat) (dirty : List Nat) :
    SortedByHeight height (scheduleWave height dirty) := by
  induction dirty with
  | nil => simp [scheduleWave, SortedByHeight]
  | cons x xs ih => exact insertByHeight_sorted ih

theorem mem_scheduleWave_iff (height : Nat → Nat) (dirty : List Nat) (x : Nat) :
    x ∈ scheduleWave height dirty ↔ x ∈ dirty := by
  induction dirty with
  | nil => simp [scheduleWave]
  | cons a as ih => simp [scheduleWave, mem_insertByHeight, ih]

/-- Concrete `S1` (`tests/lean.test.ts`) counterexample:
    `m1` (1, height 1) feeds child memo `child` (3, height 2); owner memo `m2` (2, height 1)
    reads its own child (`REACTIVE_OWNER_READS`, edge `3 → 2`), violating height monotonicity
    (`height 3 = 2 ≥ 1 = height 2`). Ascending-height scheduling evaluates `m2` (index 1)
    strictly before its dependency `child` (index 2), producing a glitch. -/
theorem height_inversion_glitch_counterexample :
    ∃ (edges : Nat → List Nat) (height : Nat → Nat) (wave : List Nat)
      (u v i j : Nat) (hi : i < wave.length) (hj : j < wave.length),
      wave.Nodup ∧
      SortedByHeight height wave ∧
      v ∈ edges u ∧
      height u ≥ height v ∧
      wave[i] = u ∧
      wave[j] = v ∧
      j < i := by
  let edges : Nat → List Nat := fun n =>
    match n with
    | 0 => [1, 4]
    | 1 => [3]
    | 2 => [4]
    | 3 => [2]
    | _ => []
  let height : Nat → Nat := fun n =>
    match n with
    | 0 => 0
    | 1 => 1
    | 2 => 1
    | 3 => 2
    | 4 => 2
    | _ => 0
  let wave : List Nat := scheduleWave height [1, 2, 3, 4]
  have hWaveEq : wave = [1, 2, 3, 4] := rfl
  refine ⟨edges, height, wave, 3, 2, 2, 1, by simp [hWaveEq], by simp [hWaveEq], ?_, ?_, ?_, ?_, ?_, ?_, ?_⟩
  · exact scheduleWave_nodup height [1, 2, 3, 4]
  · exact scheduleWave_sorted height [1, 2, 3, 4]
  · simp [edges]
  · simp [height]
  · simp [hWaveEq]
  · simp [hWaveEq]
  · omega

end SolidMatter.HeightDag
