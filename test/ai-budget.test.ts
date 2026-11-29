import test from "node:test";
import assert from "node:assert/strict";

const { canSpend, addSpend, remainingUsd, describeBudget, roundUsd } = await import("@/lib/ai");
import type { JobCostBudget } from "@/lib/ai";

test("budget: null cap = unlimited (no job cap configured)", () => {
  assert.equal(canSpend({ maxCostUsd: null, spentUsd: 0 }, 1e9), true);
  assert.equal(remainingUsd({ maxCostUsd: null, spentUsd: 5 }), Infinity);
});

test("budget: spend allowed while within the cap, denied once it would be exceeded", () => {
  const budget = { maxCostUsd: 1.0, spentUsd: 0.5 };
  assert.equal(canSpend(budget, 0.5), true, "exactly filling the cap is allowed");
  assert.equal(canSpend(budget, 0.5000001), false, "one micro-dollar over is denied");
  assert.equal(canSpend(budget, 1.0), false, "a bigger op is denied");
  assert.equal(canSpend(budget, 0), true, "zero-cost ops are always allowed");
});

test("budget: addSpend accumulates and round-trips through the cap check", () => {
  let budget: JobCostBudget = { maxCostUsd: 1.05, spentUsd: 0 };
  budget = addSpend(budget, 0.56); // 8s video × $0.07
  budget = addSpend(budget, 0.039); // 1 image
  assert.equal(budget.spentUsd, roundUsd(0.599));
  // Remaining = 1.05 − 0.599 = 0.451. A next video (0.56) exceeds it; an image (0.039) fits.
  assert.equal(canSpend(budget, 0.56), false, "0.599 + 0.56 > 1.05 — a next video no longer fits");
  assert.equal(canSpend(budget, 0.039), true, "0.599 + 0.039 ≤ 1.05 — an image still fits");
});

test("budget: remaining + describe are honest (no cap, at cap, over-cap-safe)", () => {
  assert.equal(remainingUsd({ maxCostUsd: 2, spentUsd: 0.5 }), 1.5);
  assert.equal(remainingUsd({ maxCostUsd: 2, spentUsd: 2 }), 0);
  assert.equal(remainingUsd({ maxCostUsd: 2, spentUsd: 2.5 }), 0, "never negative");
  assert.ok(describeBudget({ maxCostUsd: null, spentUsd: 0 }).includes("no cost cap"));
  assert.ok(describeBudget({ maxCostUsd: 2, spentUsd: 0.5 }).includes("$0.500 of $2.000"));
  assert.ok(describeBudget({ maxCostUsd: 2, spentUsd: 0.5 }).includes("1.500 remaining"));
});
