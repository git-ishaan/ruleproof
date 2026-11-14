/** Success rates, 95% Wilson intervals, Fisher's exact test, and the verdict rules. */

/** 95% Wilson score interval for k successes out of n. */
export function wilson(k: number, n: number, z = 1.959964): [number, number] {
  if (n === 0) return [0, 1];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const center = (p + (z * z) / (2 * n)) / d;
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

function logFact(n: number): number {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

/**
 * One-sided Fisher exact test: the probability of seeing at least `a` successes "with the rule"
 * if the rule made no difference. Table: with a/n1, without b/n2.
 */
export function fisherGreater(a: number, n1: number, b: number, n2: number): number {
  const k = a + b;
  const n = n1 + n2;
  const logC = (x: number, y: number) => logFact(x) - logFact(y) - logFact(x - y);
  const denom = logC(n, k);
  let p = 0;
  for (let x = a; x <= Math.min(k, n1); x++) if (k - x <= n2) p += Math.exp(logC(n1, x) + logC(n2, k - x) - denom);
  return Math.min(1, p);
}

export type Verdict = "works" | "redundant" | "ignored" | "inconsistent" | "inconclusive";

export const VERDICTS: { id: Verdict; symbol: string; word: string; plain: string }[] = [
  { id: "works", symbol: "✅", word: "Works", plain: "[works]" },
  { id: "redundant", symbol: "🗑️", word: "Redundant", plain: "[redundant]" },
  { id: "ignored", symbol: "❌", word: "Ignored", plain: "[ignored]" },
  { id: "inconsistent", symbol: "⚠️", word: "Inconsistent", plain: "[inconsistent]" },
  { id: "inconclusive", symbol: "❓", word: "Inconclusive", plain: "[inconclusive]" },
];

export interface ArmCounts {
  pass: number;
  /** Trials that produced a usable result (agent finished, checker agreed with itself). */
  n: number;
  /** Trials where the checker gave different answers on the same output. */
  flaky: number;
  /** Trials where the agent failed, timed out, or the checker couldn't run. */
  errors: number;
}

export interface Thresholds {
  /** with − without needed for "works". */
  effect: number;
  /** p-value needed for "works". */
  alpha: number;
  /** Both rates at or above this means "redundant". */
  high: number;
  /** A with-rate at or below this means "ignored". */
  low: number;
}

export const DEFAULTS: Thresholds = { effect: 0.4, alpha: 0.1, high: 0.8, low: 0.4 };

export interface Judgement {
  verdict: Verdict;
  withRate: number;
  withoutRate: number;
  withCi: [number, number];
  withoutCi: [number, number];
  p: number;
  /** Fewer than 10 usable trials per arm. */
  lowConfidence: boolean;
  reason: string;
}

/** The PRD's verdict rules, applied in order: inconclusive, works, redundant, ignored, inconsistent. */
export function judge(w: ArmCounts, wo: ArmCounts, t: Thresholds = DEFAULTS): Judgement {
  const withRate = w.n ? w.pass / w.n : 0;
  const withoutRate = wo.n ? wo.pass / wo.n : 0;
  const p = fisherGreater(w.pass, w.n, wo.pass, wo.n);
  const base = { withRate, withoutRate, withCi: wilson(w.pass, w.n), withoutCi: wilson(wo.pass, wo.n), p, lowConfidence: Math.min(w.n, wo.n) < 10 };
  if (w.flaky + wo.flaky > 0) return { ...base, verdict: "inconclusive", reason: "checker not deterministic; edit the probe" };
  if (w.n < 2 || wo.n < 2) return { ...base, verdict: "inconclusive", reason: w.errors + wo.errors ? "too many failed trials; see the run log" : "not enough trials" };
  if (withRate - withoutRate >= t.effect && p < t.alpha) return { ...base, verdict: "works", reason: "followed with the rule, not without it" };
  if (withRate >= t.high && withoutRate >= t.high) return { ...base, verdict: "redundant", reason: "the agent does this without the rule" };
  if (withRate <= t.low) return { ...base, verdict: "ignored", reason: "rarely followed even with the rule" };
  return { ...base, verdict: "inconsistent", reason: withRate - withoutRate >= t.effect ? `an effect, but not significant (p = ${p.toFixed(2)}); try more trials` : "followed some of the time either way" };
}
