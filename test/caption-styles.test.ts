import test from "node:test";
import assert from "node:assert/strict";
import type { CaptionGroup } from "@/lib/subtitles";

// Caption style presets (MoneyPrinterTurbo-style subtitle styling): the ASS
// generator supports position/size/colour — the presets map names to those
// parameters. These tests pin the generated ASS style line so a preset change
// (or a style-line field slip) is visible.
const { buildAssSubtitles, subtitleOptionsFor, normalizeCaptionStyle, DEFAULT_SUBTITLE_OPTIONS } = await import("@/lib/subtitles");

const sampleGroups: CaptionGroup[] = [
  { start: 0.5, end: 2.0, words: [{ word: "The", start: 0.5, end: 0.8 }, { word: "pump", start: 0.9, end: 1.2 }, { word: "fails", start: 1.3, end: 1.8 }] },
];

/**
 * Parse the `Style: Cap,…` line into its 23 ASS fields (per the file's own
 * Format line):
 * 0 Name, 1 Fontname, 2 Fontsize, 3 PrimaryColour, 4 SecondaryColour,
 * 5 OutlineColour, 6 BackColour, 7 Bold, 8 Italic, 9 Underline, 10 StrikeOut,
 * 11 ScaleX, 12 ScaleY, 13 Spacing, 14 Angle, 15 BorderStyle, 16 Outline,
 * 17 Shadow, 18 Alignment, 19 MarginL, 20 MarginR, 21 MarginV, 22 Encoding
 */
function fields(ass: string): string[] {
  const line = ass.split("\n").find((l) => l.startsWith("Style: Cap,"));
  assert.ok(line, "ASS file has a Cap style line");
  return (line as string).replace(/^Style: /, "").split(",");
}

test("default style keeps the existing look (size 84, bottom-center, cyan karaoke highlight)", () => {
  const f = fields(buildAssSubtitles(sampleGroups, subtitleOptionsFor(1080, 1920, "default")));
  assert.equal(f[0], "Cap");
  assert.equal(f[1], DEFAULT_SUBTITLE_OPTIONS.fontName);
  assert.equal(f[2], "84");
  assert.equal(f[3], "&H00FFFFFF");
  assert.equal(f[4], "&H0000D7FF", "karaoke highlight colour is present");
  assert.equal(f[16], "7", "outline width unchanged");
  assert.equal(f[18], "2", "ASS alignment 2 = bottom-center");
  assert.equal(f[21], "420", "bottom margin");
});

test("large style increases font size and keeps bottom placement", () => {
  const opts = subtitleOptionsFor(1080, 1920, "large");
  assert.ok(opts.fontSize > 84, `large font ${opts.fontSize} > 84`);
  assert.equal(opts.alignment, 2, "bottom-center");
  assert.ok(opts.marginV > 420, "sits a bit lower/roomier");
  assert.equal(opts.highlightColour, DEFAULT_SUBTITLE_OPTIONS.highlightColour, "keeps the karaoke tint");
  const f = fields(buildAssSubtitles(sampleGroups, opts));
  assert.equal(f[2], String(opts.fontSize));
  assert.equal(f[18], "2");
  assert.equal(f[21], String(opts.marginV));
});

test("center style places captions in the middle of the frame", () => {
  const opts = subtitleOptionsFor(1080, 1920, "center");
  assert.equal(opts.alignment, 8, "ASS alignment 8 = middle-center");
  assert.equal(opts.marginV, 0, "no margin when centered");
  const f = fields(buildAssSubtitles(sampleGroups, opts));
  assert.equal(f[18], "8");
  assert.equal(f[21], "0");
});

test("clean style removes the karaoke highlight (base colour = highlight colour)", () => {
  const opts = subtitleOptionsFor(1080, 1920, "clean");
  assert.equal(opts.highlightColour, opts.baseColour, "no tint — spoken word matches base text");
  assert.equal(opts.alignment, 2, "bottom-center");
  assert.ok(opts.fontSize < 84, "slightly smaller");
  const f = fields(buildAssSubtitles(sampleGroups, opts));
  assert.equal(f[3], f[4], "ASS style shows identical primary/secondary colours");
  assert.equal(f[18], "2");
});

test("small sources stay scaled while the preset applies", () => {
  const largeFull = subtitleOptionsFor(1080, 1920, "large");
  const largeSmall = subtitleOptionsFor(540, 960, "large");
  assert.ok(largeSmall.fontSize < largeFull.fontSize, "small source → smaller font");
  assert.equal(largeSmall.alignment, 2);
  const centerSmall = subtitleOptionsFor(540, 960, "center");
  assert.equal(centerSmall.alignment, 8);
  assert.equal(centerSmall.marginV, 0, "center stays centered at any size");
});

test("normalizeCaptionStyle falls back to default for unknown values", () => {
  assert.equal(normalizeCaptionStyle("default"), "default");
  assert.equal(normalizeCaptionStyle("large"), "large");
  assert.equal(normalizeCaptionStyle("center"), "center");
  assert.equal(normalizeCaptionStyle("clean"), "clean");
  assert.equal(normalizeCaptionStyle("karaoke-mega"), "default", "unknown preset → default");
  assert.equal(normalizeCaptionStyle(null), "default");
  assert.equal(normalizeCaptionStyle(undefined), "default");
  assert.equal(normalizeCaptionStyle(""), "default");
});
