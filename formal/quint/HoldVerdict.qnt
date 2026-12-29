module HoldVerdict {
  // 0 is the unmounted selection, 1 and 2 are card keys. -1 means no staged key.
  var selVal: int
  var selStaged: int
  var cardAnswer: int
  var cardFlight: str
  var holdState: str
  var detailMode: str
  var busyScreen: bool
  var detailScreen: int
  var reader: str
  var inlinePending: bool
  var wakeOwed: bool
  var lastAction: str
  var lastArg: int

  val nextKey = if (selVal == 1) 2 else 1
  val target = if (selStaged == -1) selVal else selStaged
  val quiet = holdState == "NoHold" and cardFlight == "Idle"
  val waiting = cardFlight == "Waiting"

  val Inv_F1_NoTornSwitch = and {
    reader == "Plain" and waiting implies detailScreen == cardAnswer,
    detailMode == "HeldWait" implies detailScreen == selVal,
  }
  val Inv_F6_VerdictNeverHolds = and {
    lastAction == "unheld" implies (busyScreen and detailScreen == lastArg),
    reader == "Sync" and waiting implies (busyScreen and detailScreen == target),
    lastAction == "retry" implies busyScreen,
    reader == "Probe" and waiting and holdState == "NoHold" implies busyScreen,
  }
  val Inv_NoAbortedSuffixPublish = detailMode == "RestartParked" implies
    (detailScreen == selVal and not(busyScreen))
  val Inv_INV7_QuiescenceClean = quiet implies
    (selStaged == -1 and detailScreen == selVal and selVal == cardAnswer and not(busyScreen))
  val Inv_NoLostWakeAfterRerun = wakeOwed == (holdState == "RerunUserQueued")
  val AllInvariants = and {
    Inv_F1_NoTornSwitch, Inv_F6_VerdictNeverHolds, Inv_NoAbortedSuffixPublish,
    Inv_INV7_QuiescenceClean, Inv_NoLostWakeAfterRerun,
  }

  val Restart = detailMode == "RestartParked"
  val Surrender = lastAction == "unheld" and holdState == "NoHold"
  val Queued = holdState == "RerunUserQueued"
  val Landed = lastAction == "land" and quiet
  val Reblocked = lastAction == "user_continue" and waiting
  val Retried = lastAction == "retry" and busyScreen
  val InlineWake = detailMode == "SyncInline" and busyScreen

  action trace(label: str, key: int): bool = all { lastAction' = label, lastArg' = key }
  action paint(mode: str, key: int, busy: bool): bool = all {
    detailMode' = mode, detailScreen' = key, busyScreen' = busy,
  }
  action frame(committed: int, staged: int, answer: int, flight: str): bool = all {
    selVal' = committed, selStaged' = staged, cardAnswer' = answer, cardFlight' = flight,
  }
  action seat(phase: str, kind: str, owed: bool): bool = all {
    holdState' = phase, reader' = kind, wakeOwed' = owed,
    inlinePending' = if (kind == "SyncPulled") waiting else false,
  }
  action init = all {
    frame(0, -1, 0, "Idle"), seat("NoHold", "Probe", false),
    paint("Unmounted", 0, false), trace("init", 0),
  }

  action start = all {
    quiet,
    frame(selVal, nextKey, cardAnswer, "Idle"),
    seat("ActionOpen", "Probe", false), paint(detailMode, detailScreen, false),
    trace("action_start", nextKey),
  }
  action endEmpty = all {
    holdState == "ActionOpen", cardFlight == "Idle",
    frame(selVal, selStaged, cardAnswer, "Idle"), seat("ActionEndedEmpty", reader, false),
    paint(detailMode, detailScreen, false), trace("action_end", target),
  }

  // Before the first seam, an ended action with no members gives up its flush.
  action surrender(fault: str): bool = all {
    holdState == "ActionEndedEmpty",
    if (fault == "NoUnheldSurrender") all {
      seat("ActionEndedHeld", "Probe", false), frame(selVal, selStaged, cardAnswer, "Waiting"),
      paint("HeldWait", detailScreen, false),
    } else all {
      seat("NoHold", "Probe", false), frame(target, -1, cardAnswer, "Waiting"),
      paint("Shown", target, true),
    },
    trace("unheld", target),
  }
  action plainWrite = all {
    quiet,
    frame(nextKey, -1, cardAnswer, "Waiting"), seat("NoHold", "Probe", false),
    paint("Shown", nextKey, true), trace("write", nextKey),
  }

  // Yielding before action end lets a plain read join. Only a warm adopter can restart.
  action join = all {
    holdState == "ActionOpen", cardFlight == "Idle",
    frame(selVal, selStaged, cardAnswer, "Waiting"), seat("ActionOpen", "Plain", false),
    paint("HeldWait", detailScreen, false), trace("action_yield", target),
  }
  action closeHeld = all {
    holdState == "ActionOpen", waiting,
    frame(selVal, selStaged, cardAnswer, cardFlight), seat("ActionEndedHeld", reader, false),
    paint(detailMode, detailScreen, busyScreen), trace("action_end", target),
  }
  action abortPass(fault: str): bool = all {
    holdState == "ActionEndedHeld", reader == "Plain", selVal != 0,
    frame(selVal, selStaged, cardAnswer, cardFlight), seat(holdState, "Probe", false),
    paint("RestartParked", if (fault == "AbortedSuffixPublish") target else detailScreen, false),
    trace("restart", target),
  }
  action retry = all {
    detailMode == "RestartParked",
    frame(selVal, selStaged, cardAnswer, cardFlight), seat(holdState, reader, false),
    paint("HeldWait", selVal, waiting), trace("retry", target),
  }
  action inlinePull = all {
    holdState == "ActionEndedHeld", reader == "Plain",
    frame(selVal, selStaged, cardAnswer, cardFlight),
    seat(holdState, "SyncPulled", false),
    paint("HeldWait", detailScreen, false), trace("sync_pull", target),
  }
  action seamWake = all {
    reader == "SyncPulled",
    frame(selVal, selStaged, cardAnswer, cardFlight), seat(holdState, "Sync", false),
    paint("SyncInline", target, inlinePending), trace("sync_wake", target),
  }

  // Only stale frame readers are seated before the commit. Probes wait for landing.
  action resolve = all {
    waiting, holdState == "NoHold" or holdState == "ActionEndedHeld",
    detailMode != "RestartParked", reader != "SyncPulled",
    frame(selVal, selStaged, cardAnswer, "Ready"),
    seat(if (reader == "Plain") "RerunUserQueued" else "Landing", reader, reader == "Plain"),
    paint(detailMode, detailScreen, busyScreen), trace("resolve", target),
  }
  // A render callback may invalidate the answer before _queues[1] releases the root.
  action callbackWrite = all {
    holdState == "RerunUserQueued", cardFlight == "Ready",
    frame(selVal, selStaged, cardAnswer, "Waiting"), seat(holdState, reader, wakeOwed),
    paint(detailMode, detailScreen, busyScreen), trace("refresh", target),
  }
  action continueUser(fault: str): bool = all {
    holdState == "RerunUserQueued",
    frame(selVal, selStaged, cardAnswer, cardFlight),
    if (fault == "LostRerunWake") seat("NoHold", reader, wakeOwed)
    else seat(if (waiting) "ActionEndedHeld" else "Landing", reader, false),
    paint(detailMode, detailScreen, busyScreen), trace("user_continue", target),
  }
  action land(fault: str): bool = all {
    holdState == "Landing",
    frame(target, if (fault == "HeldPendingLeak") selStaged else -1, target, "Idle"),
    seat("NoHold", reader, wakeOwed), paint("Shown", target, false), trace("land", target),
  }

  action transition(fault: str): bool = any {
    start, endEmpty, surrender(fault), plainWrite, join, closeHeld,
    abortPass(fault), retry, inlinePull, seamWake, resolve, callbackWrite, continueUser(fault), land(fault),
  }
  action step = transition("None")
  action replay = any { start, endEmpty, surrender("None"), resolve, land("None") }
}
