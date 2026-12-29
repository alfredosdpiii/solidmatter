module Mutant_UnshownGuessCleansVisible {
  import GuessLane as Model from "./GuessLane"
  action init = Model::init
  action step = Model::transition("UnshownGuessCleansVisible")
  val Inv_UnshownGuessNoCleanup = Model::Inv_UnshownGuessNoCleanup
}

module Mutant_UnlinkedLaneEarlyReveal {
  import GuessLane as Model from "./GuessLane"
  action init = Model::init
  action step = Model::transition("UnlinkedLaneEarlyReveal")
  val Inv_LinkedLanesRevealTogether = Model::Inv_LinkedLanesRevealTogether
}

module Mutant_GuessOverwritesOtherLatest {
  import GuessLane as Model from "./GuessLane"
  action init = Model::init
  action step = Model::transition("GuessOverwritesOtherLatest")
  val Inv_OtherLatestPreserved = Model::Inv_OtherLatestPreserved
}
