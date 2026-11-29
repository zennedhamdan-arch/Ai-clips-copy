/**
 * ClipForge AI — per-job cost budget (Phase 5). Pure logic: the pipelines
 * own the accumulation (and persisting) of spend; this module decides.
 *
 * Policy (master requirement "stop paid ops on budget"):
 *  - maxCostUsd === null → no cap, everything allowed.
 *  - A paid operation is allowed only when
 *    spentUsd + plannedUsd <= maxCostUsd.
 *  - Once the cap is reached, remaining PAID ops are skipped (the pipeline
 *    falls back to free/procedural assets); nothing is silently charged.
 *  - Only KNOWN costs count (generated video/image). Providers without
 *    per-use pricing are never guessed.
 */

export type JobCostBudget = {
  /** Hard cap in USD, or null for no cap. */
  maxCostUsd: number | null;
  /** Cumulative known spend so far (USD). */
  spentUsd: number;
};

/** Would adding `plannedUsd` stay within the cap? (null cap = yes.) */
export function canSpend(budget: JobCostBudget, plannedUsd: number): boolean {
  if (budget.maxCostUsd === null) return true;
  return budget.spentUsd + plannedUsd <= budget.maxCostUsd + 1e-9;
}

/** The budget after an operation actually spent `usd`. */
export function addSpend(budget: JobCostBudget, usd: number): JobCostBudget {
  return { ...budget, spentUsd: roundUsd(budget.spentUsd + usd) };
}

/** Remaining spendable amount (Infinity when uncapped). */
export function remainingUsd(budget: JobCostBudget): number {
  return budget.maxCostUsd === null ? Infinity : Math.max(0, budget.maxCostUsd - budget.spentUsd);
}

/** Human-readable state for job events / the dashboard. */
export function describeBudget(budget: JobCostBudget): string {
  if (budget.maxCostUsd === null) {
    return budget.spentUsd > 0 ? `$${roundUsd(budget.spentUsd).toFixed(3)} spent (no cap set)` : "no cost cap set";
  }
  const remaining = remainingUsd(budget);
  return `$${roundUsd(budget.spentUsd).toFixed(3)} of $${budget.maxCostUsd.toFixed(3)} spent (${remaining.toFixed(3)} remaining)`;
}

export function roundUsd(usd: number): number {
  return Math.round(usd * 1e6) / 1e6;
}
