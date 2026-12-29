module GuessLane {
  // One optimistic slot. 0 denotes absence; 1, 2 and 3 are distinct answers.
  var truth: int
  var cover: int
  var guessScreen: int
  var pendingValue: int
  var revert: bool
  var shownGuess: bool  // The picture survives correction even after the override is cleared.
  var panelOwner: str
  var holdA: str
  var holdB: str
  var laneA: str
  var laneB: str
  var linked: bool
  var heldPanelOpen: bool
  var visibleLive: bool
  var otherLatest: int
  var latestAsked: bool
  var lastAction: str

  val covered = cover != 0
  val overBlocked = holdB == "Waiting"
  val ownRequest = holdA == "Refreshing"
  val laneRequest = laneA == "ChildWaiting"
  val quiet = holdA == "Idle" and holdB == "Idle"
  val Inv_CoversRevertSeparation = and {
    covered implies (not(shownGuess) and guessScreen == truth and pendingValue == 0),
    shownGuess implies (not(covered) and guessScreen == 2 and pendingValue == truth),
    revert implies (shownGuess and pendingValue != 0),
    laneA == "Shown" implies (shownGuess and revert),
    laneA == "Corrected" implies (not(revert) and pendingValue == 3 and guessScreen == 2),
  }
  val Inv_UnshownGuessNoCleanup = lastAction == "discard" implies
    (visibleLive and guessScreen == truth)
  val Inv_LinkedLanesRevealTogether = linked implies and {
    (laneB == "Shown") == shownGuess,
    overBlocked implies (not(shownGuess) and laneB == "Staged"),
  }
  val Inv_GuessDoesNotWaitOwnHold = lastAction == "seam" and ownRequest and not(overBlocked)
    implies (shownGuess and guessScreen == 2)
  val Inv_HeldContentOwned = and {
    ownRequest implies (panelOwner == "HeldFrame" and not(heldPanelOpen)),
    panelOwner == "Visible" implies heldPanelOpen,
  }
  val Inv_OtherLatestPreserved = latestAsked implies otherLatest == 1
  val Inv_QuiescentNoRevertLeak = quiet implies and {
    not(covered), pendingValue == 0, not(revert), not(shownGuess), guessScreen == truth,
  }
  val GuessInvariants = and {
    Inv_CoversRevertSeparation, Inv_UnshownGuessNoCleanup, Inv_LinkedLanesRevealTogether,
    Inv_GuessDoesNotWaitOwnHold, Inv_HeldContentOwned, Inv_OtherLatestPreserved,
    Inv_QuiescentNoRevertLeak,
  }

  val Discarded = lastAction == "discard"
  val LinkedWait = linked and overBlocked and lastAction == "seam"
  val LinkedShow = linked and shownGuess
  val OwnShow = ownRequest and shownGuess and panelOwner == "HeldFrame"
  val PanelLanded = heldPanelOpen and quiet
  val Judged = lastAction == "correct" and latestAsked
  val CorrectedCommit = lastAction == "commit" and guessScreen == 3
  val Reverted = lastAction == "commit" and guessScreen == 1

  action slot(base: int, hidden: int, screen: int, pending: int, undo: bool, shown: bool): bool = all {
    truth' = base, cover' = hidden, guessScreen' = screen,
    pendingValue' = pending, revert' = undo, shownGuess' = shown,
  }
  action lanes(parent: str, over: str, first: str, second: str, share: bool): bool = all {
    holdA' = parent, holdB' = over, laneA' = first, laneB' = second, linked' = share,
  }
  action readers(owner: str, panel: bool, live: bool, asked: bool, latest: int): bool = all {
    panelOwner' = owner,
    heldPanelOpen' = panel, visibleLive' = live, latestAsked' = asked, otherLatest' = latest,
  }
  action keepSlot = slot(truth, cover, guessScreen, pendingValue, revert, shownGuess)
  action keepReaders = readers(panelOwner, heldPanelOpen, visibleLive, latestAsked, otherLatest)

  action init = all {
    slot(1, 0, 1, 0, false, false), lanes("Idle", "Idle", "Clear", "Clear", false),
    readers("Absent", false, true, false, 0), lastAction' = "init",
  }
  action holdPanel = all {
    quiet,
    keepSlot, lanes("Refreshing", "Idle", "Clear", "Clear", false),
    readers("HeldFrame", false, visibleLive, false, 0), lastAction' = "refresh",
  }
  action stage(first: str): bool = all {
    laneA == "Clear", not(ownRequest) or first == "Staged",
    slot(truth, 2, guessScreen, 0, false, false),
    lanes(if (ownRequest) holdA else "Open", "Idle", first, "Clear", false),
    readers(panelOwner, heldPanelOpen, visibleLive, false, 0), lastAction' = "optimistic",
  }
  action link = all {
    laneA == "Staged", not(linked),
    keepSlot, lanes(holdA, "Waiting", laneA, "Staged", true), keepReaders, lastAction' = "link",
  }
  action askLatest = all {
    covered, not(latestAsked),
    keepSlot, lanes(holdA, holdB, laneA, laneB, linked),
    readers(panelOwner, heldPanelOpen, visibleLive, true, 1), lastAction' = "latest",
  }
  action settleOver = all {
    overBlocked,
    keepSlot, lanes(holdA, "Ready", laneA, laneB, linked), keepReaders, lastAction' = "resolve_b",
  }

  // A's refresh belongs to its parent. Only B's blocked `over` bars the linked reveal.
  action seam(fault: str): bool = all {
    laneA == "Staged",
    val waitA = linked and overBlocked and fault != "UnlinkedLaneEarlyReveal"
    all {
      if (waitA) keepSlot else slot(truth, 0, cover, guessScreen, true, true),
      lanes(holdA, holdB, if (waitA) laneA else "Shown",
        if (linked and not(overBlocked)) "Shown" else laneB, linked),
      readers(panelOwner, if (panelOwner == "HeldFrame") heldPanelOpen else panelOwner == "Visible",
        visibleLive, latestAsked, otherLatest), lastAction' = "seam",
    },
  }
  action answerChild = all {
    laneRequest,
    keepSlot, lanes(holdA, holdB, "Staged", laneB, linked), keepReaders, lastAction' = "resolve_child",
  }
  action endUnshown(fault: str): bool = all {
    laneRequest,
    slot(truth, 0, guessScreen, 0, false, false), lanes("Idle", "Idle", "Clear", "Clear", false),
    readers(panelOwner, heldPanelOpen, visibleLive and fault != "UnshownGuessCleansVisible", latestAsked, otherLatest),
    lastAction' = "discard",
  }

  // A correction replaces the revert slot, not the picture, until the parent commits.
  action correct(fault: str): bool = all {
    laneA == "Shown",
    slot(3, 0, guessScreen, 3, false, true), lanes(holdA, holdB, "Corrected", laneB, linked),
    readers(panelOwner, heldPanelOpen, visibleLive, latestAsked,
      if (fault == "GuessOverwritesOtherLatest") 0 else otherLatest),
    lastAction' = "correct",
  }
  action commit = all {
    shownGuess,
    slot(pendingValue, 0, pendingValue, 0, false, false), lanes("Idle", "Idle", "Clear", "Clear", false),
    readers(if (ownRequest) "Visible" else panelOwner, ownRequest or heldPanelOpen, true, latestAsked, otherLatest),
    lastAction' = "commit",
  }

  action transition(fault: str): bool = any {
    holdPanel, stage("Staged"), stage("ChildWaiting"),
    link, askLatest, settleOver, answerChild, seam(fault), endUnshown(fault), correct(fault), commit,
  }
  action step = transition("None")
  action replay = any {
    stage("Staged"), askLatest,
    all { latestAsked, seam("None") }, correct("None"), all { laneA == "Corrected", commit },
  }
}
