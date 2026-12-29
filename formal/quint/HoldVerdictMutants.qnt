module Mutant_NoUnheldSurrender {
  import HoldVerdict as Model from "./HoldVerdict"
  action init = Model::init
  action step = Model::transition("NoUnheldSurrender")
  val Inv_F6_VerdictNeverHolds = Model::Inv_F6_VerdictNeverHolds
}

module Mutant_AbortedSuffixPublish {
  import HoldVerdict as Model from "./HoldVerdict"
  action init = Model::init
  action step = Model::transition("AbortedSuffixPublish")
  val Inv_NoAbortedSuffixPublish = Model::Inv_NoAbortedSuffixPublish
}

module Mutant_LostRerunWake {
  import HoldVerdict as Model from "./HoldVerdict"
  action init = Model::init
  action step = Model::transition("LostRerunWake")
  val Inv_NoLostWakeAfterRerun = Model::Inv_NoLostWakeAfterRerun
}

module Mutant_HeldPendingLeak {
  import HoldVerdict as Model from "./HoldVerdict"
  action init = Model::init
  action step = Model::transition("HeldPendingLeak")
  val Inv_INV7_QuiescenceClean = Model::Inv_INV7_QuiescenceClean
}
