import type { Event, ScreenCut, TraceRun } from "./driver.js";

export interface RuleViolation {
  rule: string;
  message: string;
  round?: number;
  details?: unknown;
}

export interface OracleReport {
  ok: boolean;
  violations: RuleViolation[];
}

export interface CoupledInvariant {
  name: string;
  rule?: string;
  check: (visible: Record<string, unknown>, verdicts: Record<string, boolean>) => boolean;
}

export interface QuiescenceExpectation {
  expectedVisible?: Record<string, unknown>;
  expectedVerdicts?: Record<string, boolean>;
  allowErrors?: boolean;
}

function arrayEqual(a: unknown[], b: unknown[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((v, i) => deepEqual(v, b[i]));
}

function objectEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(k => Object.prototype.hasOwnProperty.call(b, k) && deepEqual(a[k], b[k]));
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && arrayEqual(a, b);
  }
  if (typeof a === "object") {
    return objectEqual(a as Record<string, unknown>, b as Record<string, unknown>);
  }
  return false;
}

export function checkNoTearing(cut: ScreenCut, invariants: CoupledInvariant[]): RuleViolation[] {
  const violations: RuleViolation[] = [];
  for (const inv of invariants) {
    if (!inv.check(cut.visible, cut.verdicts)) {
      violations.push({
        rule: inv.rule ?? "F-1",
        round: cut.round,
        message: `Torn frame violation (${inv.name})`,
        details: { visible: cut.visible, verdicts: cut.verdicts }
      });
    }
  }
  return violations;
}

export function checkDisplayAheadImmediate(
  cut: ScreenCut,
  checks: { leafId: string; expected: unknown; kind: "visible" | "verdict"; label: string }[]
): RuleViolation[] {
  const violations: RuleViolation[] = [];
  for (const chk of checks) {
    const actual = chk.kind === "verdict" ? cut.verdicts[chk.leafId] : cut.visible[chk.leafId];
    if (!deepEqual(actual, chk.expected)) {
      violations.push({
        rule: "F-6",
        round: cut.round,
        message: `Display-ahead leaf "${chk.label}" stalled or disagreed: expected ${JSON.stringify(chk.expected)}, got ${JSON.stringify(actual)}`,
        details: { leafId: chk.leafId, expected: chk.expected, actual }
      });
    }
  }
  return violations;
}

function checkVerdictsAtQuiescence(
  cut: ScreenCut,
  expectedVerdicts?: Record<string, boolean>
): RuleViolation[] {
  const violations: RuleViolation[] = [];
  for (const [leaf, pending] of Object.entries(cut.verdicts)) {
    const expected = expectedVerdicts?.[leaf] ?? false;
    if (pending !== expected) {
      violations.push({
        rule: "F-9",
        round: cut.round,
        message: `Verdict "${leaf}" did not clear at quiescence: expected ${expected}, got ${pending}`,
        details: { leaf, expected, actual: pending }
      });
    }
  }
  return violations;
}

function checkVisibleAtQuiescence(
  cut: ScreenCut,
  expectedVisible?: Record<string, unknown>
): RuleViolation[] {
  if (!expectedVisible) return [];
  const violations: RuleViolation[] = [];
  for (const [leaf, expected] of Object.entries(expectedVisible)) {
    const actual = cut.visible[leaf];
    if (!deepEqual(actual, expected)) {
      violations.push({
        rule: "F-1",
        round: cut.round,
        message: `Committed leaf "${leaf}" mismatch at quiescence: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        details: { leaf, expected, actual }
      });
    }
  }
  return violations;
}

export function checkQuiescenceClean(
  cut: ScreenCut,
  events: Event[],
  expectation: QuiescenceExpectation = {}
): RuleViolation[] {
  const violations: RuleViolation[] = [];
  if (cut.activeHolds !== 0) {
    violations.push({
      rule: "INV-7",
      round: cut.round,
      message: `Quiescence check called with activeHolds=${cut.activeHolds}`
    });
  }
  violations.push(...checkVerdictsAtQuiescence(cut, expectation.expectedVerdicts));
  violations.push(...checkVisibleAtQuiescence(cut, expectation.expectedVisible));
  if (!expectation.allowErrors) {
    const overflow = events.find(e => e.kind === "overflow");
    if (overflow) {
      violations.push({
        rule: "P6",
        round: overflow.round,
        message: "Nontermination / flush overflow recorded in trace",
        details: overflow
      });
    }
  }
  return violations;
}

export function checkErrorRecovery(cut: ScreenCut, leafId: string, expected: unknown): RuleViolation[] {
  const actual = cut.visible[leafId];
  if (deepEqual(actual, expected)) return [];
  return [
    {
      rule: "D-41",
      round: cut.round,
      message: `Error recovery failed on "${leafId}": expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      details: { leafId, expected, actual }
    }
  ];
}

export function checkGuessDiscipline(opts: {
  cut: ScreenCut;
  expectedVisible?: Record<string, unknown>;
  mustRemainLive?: boolean;
  isLive?: boolean;
  liveCount?: number;
  expectedLiveCount?: number;
}): RuleViolation[] {
  const violations: RuleViolation[] = [];
  for (const [leaf, expected] of Object.entries(opts.expectedVisible ?? {})) {
    const actual = opts.cut.visible[leaf];
    if (!deepEqual(actual, expected)) {
      violations.push({
        rule: "F-11",
        round: opts.cut.round,
        message: `Optimistic guess leaf "${leaf}" mismatch: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        details: { leaf, expected, actual }
      });
    }
  }
  if (opts.mustRemainLive && opts.isLive === false) {
    violations.push({
      rule: "D-34",
      round: opts.cut.round,
      message: "Visible content was cleaned up while still on screen (unseen guess dissolution)"
    });
  }
  if (opts.expectedLiveCount !== undefined && opts.liveCount !== opts.expectedLiveCount) {
    violations.push({
      rule: "D-34",
      round: opts.cut.round,
      message: `Live owner count mismatch: expected ${opts.expectedLiveCount}, got ${opts.liveCount}`
    });
  }
  return violations;
}

export function checkStoreViewParity(actual: unknown, expected: unknown, label = "store"): RuleViolation[] {
  if (deepEqual(actual, expected)) return [];
  return [
    {
      rule: "O7",
      message: `Store view parity violated for ${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      details: { actual, expected }
    }
  ];
}

export function checkTraceInvariants(
  run: TraceRun,
  opts: {
    coupled?: CoupledInvariant[];
    quiescence?: QuiescenceExpectation;
  } = {}
): OracleReport {
  const violations: RuleViolation[] = [];
  for (const cut of run.cuts) {
    if (opts.coupled) violations.push(...checkNoTearing(cut, opts.coupled));
    if (cut.activeHolds === 0 && opts.quiescence) {
      violations.push(...checkQuiescenceClean(cut, run.events, opts.quiescence));
    }
  }
  for (const ev of run.events) {
    if (ev.kind === "overflow") {
      violations.push({
        rule: "P6",
        round: ev.round,
        message: "Runaway flush / nontermination event detected",
        details: ev
      });
    }
  }
  return { ok: violations.length === 0, violations };
}

export function combineReports(...lists: RuleViolation[][]): OracleReport {
  const violations = lists.flat();
  return { ok: violations.length === 0, violations };
}
