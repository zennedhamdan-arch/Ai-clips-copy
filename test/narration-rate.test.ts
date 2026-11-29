import test from "node:test";
import assert from "node:assert/strict";

// Narration speed normalization (MoneyPrinterTurbo-style voiceover rate):
// atempo is stable in 0.5-2.0, so anything else is clamped or defaulted.
const { normalizeNarrationRate, NARRATION_RATE_MIN, NARRATION_RATE_MAX, NARRATION_RATE_DEFAULT } = await import("@/lib/narration-rate");

test("1 and 1.0 are the normal pace", () => {
  assert.equal(normalizeNarrationRate(1), 1);
  assert.equal(normalizeNarrationRate("1"), 1);
  assert.equal(normalizeNarrationRate(NARRATION_RATE_DEFAULT), 1);
});

test("in-range rates are preserved (rounded to 2 decimals)", () => {
  assert.equal(normalizeNarrationRate(0.75), 0.75);
  assert.equal(normalizeNarrationRate(1.25), 1.25);
  assert.equal(normalizeNarrationRate(1.5), 1.5);
  assert.equal(normalizeNarrationRate(2), 2);
  assert.equal(normalizeNarrationRate(1.234), 1.23, "rounded to 2 decimals");
  assert.equal(normalizeNarrationRate("0.9"), 0.9, "numeric strings accepted");
});

test("out-of-range rates are clamped into the atempo-stable 0.5-2.0 window", () => {
  assert.equal(NARRATION_RATE_MIN, 0.5);
  assert.equal(NARRATION_RATE_MAX, 2);
  assert.equal(normalizeNarrationRate(0.3), 0.5, "below min → 0.5");
  assert.equal(normalizeNarrationRate(0.01), 0.5);
  assert.equal(normalizeNarrationRate(2.5), 2, "above max → 2");
  assert.equal(normalizeNarrationRate(10), 2);
});

test("invalid values fall back to the normal pace instead of breaking the render", () => {
  assert.equal(normalizeNarrationRate(0), 1, "zero → default");
  assert.equal(normalizeNarrationRate(-1), 1, "negative → default");
  assert.equal(normalizeNarrationRate(null), 1, "null → default");
  assert.equal(normalizeNarrationRate(undefined), 1, "undefined → default");
  assert.equal(normalizeNarrationRate("abc"), 1, "non-numeric string → default");
  assert.equal(normalizeNarrationRate(NaN), 1, "NaN → default");
  assert.equal(normalizeNarrationRate(Infinity), 1, "Infinity → default");
});
