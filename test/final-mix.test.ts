import test from "node:test";
import assert from "node:assert/strict";
import { planFinalMixAudio } from "@/lib/ffmpeg";

/**
 * Regression: the final mix used `amix=duration=first`, which ends the WHOLE
 * audio mix when the first (delayed) narration input ends — a 124.3s video
 * shipped with an 11.8s AAC stream, silently dropping every later narration
 * section. The planner must now:
 *   - keep every narration part in the mix (duration=longest),
 *   - keep each part at its section offset (adelay),
 *   - bound the mixed stream to the body video duration (apad + atrim),
 *   - keep the looped music bed across the full duration.
 *
 * These tests exercise the pure filtergraph planner (no FFmpeg binary needed);
 * composeFinalShort passes the plan straight to -filter_complex.
 */

const BODY_SEC = 124.3;
const BODY = "124.300";

/** Extract the final amix stage (the one that writes [aout]). */
function amixStage(plan: ReturnType<typeof planFinalMixAudio>): string {
  const stage = plan.filterComplex.split(";").find((f) => f.includes("amix=") && f.endsWith("[aout]"));
  assert.ok(stage, `plan has an amix stage writing [aout]:\n${plan.filterComplex}`);
  return stage as string;
}

test("A: two sections — first 0-10s, second starting at 15s — both get their offsets", () => {
  const plan = planFinalMixAudio({
    durationSec: BODY_SEC,
    narrationParts: [{ startSec: 0 }, { startSec: 15 }],
  });
  assert.ok(plan.hasAudio);
  assert.ok(
    plan.filterComplex.includes("[1:a]aresample=44100,asetpts=PTS-STARTPTS,adelay=0:all=1[narr0]"),
    "first section plays from 0s:\n" + plan.filterComplex,
  );
  assert.ok(
    plan.filterComplex.includes("[2:a]aresample=44100,asetpts=PTS-STARTPTS,adelay=15000:all=1[narr1]"),
    "second section starts at 15s (15000ms delay):\n" + plan.filterComplex,
  );
});

test("B: the second narration is present in the final mix (not cut when the first ends)", () => {
  const plan = planFinalMixAudio({
    durationSec: BODY_SEC,
    narrationParts: [{ startSec: 0 }, { startSec: 15 }],
  });
  const stage = amixStage(plan);
  assert.ok(stage.startsWith("[narr0][narr1]"), `both narration feeds enter amix: ${stage}`);
  assert.ok(stage.includes("inputs=2"), "amix sees both narration inputs");
  assert.ok(stage.includes("duration=longest"), "mix outlives early-ending sections");
  assert.ok(!stage.includes("duration=first"), "the truncating duration=first is gone");
});

test("C: the final audio stream is bounded to the intended video duration", () => {
  const plan = planFinalMixAudio({
    durationSec: BODY_SEC,
    narrationParts: [{ startSec: 0 }, { startSec: 15 }], // last section ends well before 124.3s
  });
  const stage = amixStage(plan);
  assert.ok(stage.includes("apad"), "silence-pads the mix so audio outlasts the last narration");
  assert.ok(stage.includes(`atrim=duration=${BODY}`), `trimmed to the body duration: ${stage}`);
  assert.ok(stage.endsWith("asetpts=PTS-STARTPTS[aout]"), "timestamps reset after the bound");
  // pad-then-trim must come AFTER the amix stage's mixing, not pad the first file
  const mixPos = stage.indexOf("amix=");
  const padPos = stage.indexOf("apad");
  assert.ok(padPos > mixPos, "padding happens after mixing, not on a single narration input");
});

test("D: optional music continues across the full output duration", () => {
  const plan = planFinalMixAudio({
    durationSec: BODY_SEC,
    narrationParts: [{ startSec: 0 }, { startSec: 15 }],
    music: { volume: 0.16 },
  });
  assert.equal(plan.musicInputIndex, 3, "music is the input after the two narration parts");
  const musicStage = plan.filterComplex.split(";").find((f) => f.endsWith("[music]"));
  assert.ok(musicStage, "music stage present");
  assert.ok(
    (musicStage as string).includes(`atrim=duration=${BODY}`),
    `looped bed is cut exactly at the body duration: ${musicStage}`,
  );
  assert.ok((musicStage as string).includes("volume=0.160"), "existing ducking volume preserved");
  assert.ok((musicStage as string).includes("afade=t=out:st=123.100:d=1.200"), "fade-out scheduled at the end of the video");
  const stage = amixStage(plan);
  assert.ok(stage.startsWith("[narr0][narr1][music]"), "music feeds the same full-duration mix");
  assert.ok(stage.includes("inputs=3"), "all three sources mixed");
});

test("E: differing narration durations never drop a part", () => {
  const plan = planFinalMixAudio({
    durationSec: 200,
    narrationParts: [
      { startSec: 0 }, // short hook
      { startSec: 25 }, // long middle section
      { startSec: 60 }, // short closer
    ],
  });
  const stage = amixStage(plan);
  assert.ok(stage.startsWith("[narr0][narr1][narr2]"), "every part feeds the mix");
  assert.ok(stage.includes("inputs=3"), "three narration inputs mixed");
  assert.ok(stage.includes("duration=longest"), "no part can truncate another");
  assert.ok(stage.includes(`atrim=duration=200.000`), "bounded to the 200s body");
  assert.ok(plan.filterComplex.includes("adelay=0:all=1"));
  assert.ok(plan.filterComplex.includes("adelay=25000:all=1"));
  assert.ok(plan.filterComplex.includes("adelay=60000:all=1"), "each part keeps its section offset");
});

test("documentary shape (no narration parts, music only) still mixes a full-length bed", () => {
  const plan = planFinalMixAudio({
    durationSec: BODY_SEC,
    narrationParts: [],
    music: { volume: 0.15 },
  });
  assert.ok(plan.hasAudio);
  const stage = amixStage(plan);
  assert.ok(stage.startsWith("[music]"), "music-only mix");
  assert.ok(stage.includes("inputs=1"));
  assert.ok(stage.includes("duration=longest"));
  assert.ok(stage.includes(`atrim=duration=${BODY}`), "music-only mix still bounded to the body");
});

test("no audio at all: video-only fallback plan", () => {
  const plan = planFinalMixAudio({ durationSec: BODY_SEC, narrationParts: [], music: null });
  assert.equal(plan.hasAudio, false);
  assert.equal(plan.filterComplex, "");
  assert.equal(plan.musicInputIndex, null);
});

test("negative guard: duration=first never appears in any scenario", () => {
  const scenarios: Array<ReturnType<typeof planFinalMixAudio>> = [
    planFinalMixAudio({ durationSec: 30, narrationParts: [{ startSec: 0 }] }),
    planFinalMixAudio({ durationSec: 30, narrationParts: [{ startSec: 0 }, { startSec: 10 }, { startSec: 20 }] }),
    planFinalMixAudio({ durationSec: 30, narrationParts: [{ startSec: 2 }], music: { volume: 0.1 } }),
    planFinalMixAudio({ durationSec: 30, narrationParts: [], music: { volume: 0.1 } }),
  ];
  for (const plan of scenarios) {
    assert.ok(!plan.filterComplex.includes("duration=first"), plan.filterComplex);
  }
});
