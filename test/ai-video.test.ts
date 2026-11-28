import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const {
  clampVideoDuration,
  buildVideoPrompt,
  looksLikeMp4,
  extractVideoFromInteraction,
  shouldTryVideoGeneration,
  createGeminiVideoProvider,
  generateVideo,
  buildClipForgeRegistry,
  createModelRegistry,
  selectForRequirement,
} = await import("@/lib/ai");
import type { VideoGenProvider, VideoPollState } from "@/lib/ai";

/** A plausible MP4: size field + "ftyp" brand + padding to minBytes. */
function makeMp4Bytes(minBytes: number): Buffer {
  const head = Buffer.from([0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 0, 1]);
  const pad = Buffer.alloc(Math.max(0, minBytes - head.length), 7);
  return Buffer.concat([head, pad]);
}

function videoStep(dataOrUri: { data?: string; uri?: string }) {
  return {
    steps: [{ type: "model_output", content: [{ type: "video", mime_type: "video/mp4", ...dataOrUri }] }],
  };
}

/* ------------------------------ pure helpers ------------------------------ */

test("video: clampVideoDuration to the verified 3–15s window", () => {
  assert.equal(clampVideoDuration(1), 3);
  assert.equal(clampVideoDuration(0), 3);
  assert.equal(clampVideoDuration(8.4), 8);
  assert.equal(clampVideoDuration(15), 15);
  assert.equal(clampVideoDuration(20), 15);
  assert.equal(clampVideoDuration(NaN), 3);
});

test("video: buildVideoPrompt — scene description + style + no-text guard", () => {
  const prompt = buildVideoPrompt(" A  market  at dawn ");
  assert.ok(prompt.startsWith("A market at dawn."));
  assert.ok(prompt.includes("9:16 vertical video"));
  assert.ok(prompt.includes("No on-screen text"));
  assert.equal(buildVideoPrompt("  "), "");
});

test("video: looksLikeMp4 — ftyp brand check", () => {
  assert.equal(looksLikeMp4(makeMp4Bytes(100)), true);
  assert.equal(looksLikeMp4(Buffer.from("definitely not an mp4 file")), false);
  assert.equal(looksLikeMp4(Buffer.alloc(8)), false);
});

test("video: extractVideoFromInteraction — finds the model_output video part", () => {
  const b64 = Buffer.from("fake-video").toString("base64");
  // The API uses `data` for inline base64 and `uri` for hosted delivery.
  assert.deepEqual(extractVideoFromInteraction(videoStep({ data: b64 })), { base64: b64, mimeType: "video/mp4" });
  assert.deepEqual(extractVideoFromInteraction(videoStep({ uri: "https://x/v.mp4" })), { uri: "https://x/v.mp4", mimeType: "video/mp4" });
  assert.equal(extractVideoFromInteraction({ steps: [{ type: "model_output", content: [{ type: "text", mime_type: "text/plain" }] }] }), null);
  assert.equal(extractVideoFromInteraction({}), null);
});

test("video: shouldTryVideoGeneration — both flags + key + prompt + job wait budget", () => {
  const base = {
    videoGenEnabled: true, paidGenerationEnabled: true, apiKey: "gk",
    visualPrompt: "a scene", jobWaitRemainingSec: 100, maxWaitSec: 300,
  };
  assert.equal(shouldTryVideoGeneration(base), true);
  assert.equal(shouldTryVideoGeneration({ ...base, videoGenEnabled: false }), false, "feature flag off → no");
  assert.equal(shouldTryVideoGeneration({ ...base, paidGenerationEnabled: false }), false, "paid gate off → no");
  assert.equal(shouldTryVideoGeneration({ ...base, apiKey: "" }), false, "no key → no");
  assert.equal(shouldTryVideoGeneration({ ...base, visualPrompt: " " }), false, "no prompt → no");
  assert.equal(shouldTryVideoGeneration({ ...base, jobWaitRemainingSec: 0 }), false, "job wait budget exhausted → no");
  assert.equal(shouldTryVideoGeneration({ ...base, maxWaitSec: 0 }), false, "no per-video budget → no");
});

/* ------------------------- gemini provider (fake fetch) ------------------- */

function geminiFetch(script: Array<{ match: string; status: number; body: unknown }>): typeof fetch {
  return (async (url: string, init?: RequestInit) => {
    const entry = script.find((s) => s.match === url) ?? script.find((s) => s.match === "*");
    if (!entry) throw new Error(`unexpected fetch: ${url}`);
    void init;
    return new Response(JSON.stringify(entry.body), { status: entry.status, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
}

test("video: gemini provider — background submit → id; poll in_progress → ready", async () => {
  const mp4 = makeMp4Bytes(200_000).toString("base64");
  // Stateful fake: POST creates the interaction; GET #1 is in_progress,
  // GET #2 is completed with the video part.
  let getPolls = 0;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    void init;
    if (url === "https://api.test/v1beta/interactions") {
      return new Response(JSON.stringify({ id: "v1_bg", status: "in_progress" }), { status: 200 });
    }
    getPolls += 1;
    const body = getPolls === 1
      ? { id: "v1_bg", status: "in_progress", steps: [] }
      : { id: "v1_bg", status: "completed", ...videoStep({ data: mp4 }) };
    return new Response(JSON.stringify(body), { status: 200 });
  }) as unknown as typeof fetch;
  const provider = createGeminiVideoProvider({ apiKey: "gk", baseUrl: "https://api.test/v1beta", model: "gemini-omni-1.2-flash", fetchImpl });
  assert.equal(provider.provider, "gemini");
  const submission = await provider.submit("A test scene", { aspectRatio: "9:16", durationSec: 8 });
  assert.equal(submission.providerTaskId, "v1_bg");

  const first = await provider.poll(submission);
  assert.deepEqual(first, { status: "in_progress" });
  const second = await provider.poll(submission);
  assert.equal(second.status, "ready");
  if (second.status === "ready") assert.equal(second.video.mimeType, "video/mp4");
});

test("video: gemini provider — background 400 falls back to bounded foreground submit", async () => {
  let sawBackground = false;
  let sawForeground = false;
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    void url;
    const body = JSON.parse(String(init?.body ?? "{}"));
    if (body.background === true) {
      sawBackground = true;
      return new Response(JSON.stringify({ error: { message: "background not supported" } }), { status: 400 });
    }
    sawForeground = true;
    return new Response(JSON.stringify({ id: "v1_fg", status: "in_progress" }), { status: 200 });
  }) as unknown as typeof fetch;
  const provider = createGeminiVideoProvider({ apiKey: "gk", baseUrl: "https://api.test/v1beta", fetchImpl });
  const submission = await provider.submit("A scene", { durationSec: 5 });
  assert.equal(submission.providerTaskId, "v1_fg");
  assert.equal(sawBackground, true, "tried background first");
  assert.equal(sawForeground, true, "fell back to foreground");
});

test("video: gemini provider — poll failed → failed state with provider reason", async () => {
  const fetchImpl = geminiFetch([
    { match: "*", status: 200, body: { id: "v1_x", status: "failed", error: { message: "safety block" } } },
  ]);
  const provider = createGeminiVideoProvider({ apiKey: "gk", baseUrl: "https://api.test/v1beta", fetchImpl });
  const state = await provider.poll({ providerTaskId: "v1_x", provider: "gemini", model: "m" });
  assert.equal(state.status, "failed");
  if (state.status === "failed") assert.equal(state.error, "safety block");
});

/* ------------------------------ generateVideo ----------------------------- */

function fakeProvider(stateSequence: VideoPollState[]): { provider: VideoGenProvider; calls(): number } {
  let calls = 0;
  return {
    provider: {
      provider: "fake",
      model: "fake-model",
      submit: async () => ({ providerTaskId: "t1", provider: "fake", model: "fake-model" }),
      poll: async () => {
        const state = stateSequence[Math.min(calls, stateSequence.length - 1)] ?? stateSequence[stateSequence.length - 1];
        calls += 1;
        return state;
      },
    },
    calls: () => calls,
  };
}

test("video: generateVideo — polls to completion, verifies + writes, accounts cost", async () => {
  const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vgen-"));
  const outPath = path.join(outDir, "scene.mp4");
  const mp4 = makeMp4Bytes(200_000);
  const provider = fakeProvider([
    { status: "in_progress" },
    { status: "in_progress" },
    { status: "ready", video: { base64: mp4.toString("base64"), mimeType: "video/mp4" } },
  ]).provider;
  let sleeps = 0;
  const result = await generateVideo({
    prompt: "A scene",
    outPath,
    provider,
    durationSec: 8,
    maxWaitSec: 300,
    pollIntervalMs: 1,
    minBytes: 100_000,
    costPerSecondUsd: 0.07,
    sleepImpl: async () => { sleeps += 1; },
  });
  assert.equal(sleeps, 2, "slept between in_progress polls");
  assert.equal(result.bytes, mp4.length);
  assert.equal(result.provider, "fake");
  assert.equal(result.durationSec, 8);
  assert.ok(Math.abs(result.costUsd - 0.56) < 1e-9, `cost 8s × $0.07 = $0.56 (got ${result.costUsd})`);
  const written = await fsp.readFile(outPath);
  assert.equal(written.length, mp4.length);
  await fsp.rm(outDir, { recursive: true, force: true });
});

test("video: generateVideo — URI delivery downloads the hosted file", async () => {
  const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "vgen-uri-"));
  const outPath = path.join(outDir, "scene.mp4");
  const mp4 = makeMp4Bytes(200_000);
  const provider = fakeProvider([
    { status: "ready", video: { uri: "https://files.example/v.mp4", mimeType: "video/mp4" } },
  ]).provider;
  const fetchImpl = (async (url: string) => {
    assert.equal(url, "https://files.example/v.mp4");
    return new Response(new Uint8Array(mp4));
  }) as unknown as typeof fetch;
  const result = await generateVideo({
    prompt: "A scene",
    outPath,
    provider,
    durationSec: 5,
    maxWaitSec: 300,
    minBytes: 100_000,
    fetchImpl,
  });
  assert.equal(result.bytes, mp4.length);
  await fsp.rm(outDir, { recursive: true, force: true });
});

test("video: generateVideo — wait budget exceeded → interrupted (never unbounded)", async () => {
  const provider = fakeProvider([{ status: "in_progress" }]).provider;
  await assert.rejects(
    generateVideo({ prompt: "x", outPath: "/tmp/x.mp4", provider, maxWaitSec: 0, pollIntervalMs: 1, sleepImpl: async () => {} }),
    (error: Error & { kind?: string; retryable?: boolean }) => error.kind === "interrupted" && /wait budget/.test(error.message) && error.retryable === false,
  );
});

test("video: generateVideo — provider failure surfaces as a non-retryable AppError (fallback trigger)", async () => {
  const provider = fakeProvider([{ status: "failed", error: "safety block" }]).provider;
  await assert.rejects(
    generateVideo({ prompt: "x", outPath: "/tmp/x.mp4", provider, maxWaitSec: 300, sleepImpl: async () => {} }),
    (error: Error & { kind?: string }) => error.kind === "invalid_ai_output" && /safety block/.test(error.message),
  );
});

test("video: generateVideo — invalid bytes rejected (not a real MP4 / too small)", async () => {
  const provider = fakeProvider([
    { status: "ready", video: { base64: Buffer.from("tiny").toString("base64"), mimeType: "video/mp4" } },
  ]).provider;
  await assert.rejects(
    generateVideo({ prompt: "x", outPath: "/tmp/x.mp4", provider, minBytes: 100_000, sleepImpl: async () => {} }),
    (error: Error & { kind?: string }) => error.kind === "invalid_ai_output" && /verification/.test(error.message),
  );
});

/* -------------------------------- registry -------------------------------- */

test("registry: text_to_video selection — paid-gated, credential-checked, async-capable", () => {
  const registry = createModelRegistry(buildClipForgeRegistry());

  const disabled = selectForRequirement(registry, { allOf: ["text_to_video"] }, {
    paidGenerationEnabled: false,
    env: { GEMINI_API_KEY: "gk" },
  });
  assert.equal(disabled.eligible.length, 0, "no silent paid use when the paid gate is off");
  assert.equal(disabled.rejected.find((r) => r.model.id === "gemini-omni-video")?.reason, "paid_disabled");

  const noKey = selectForRequirement(registry, { allOf: ["text_to_video"] }, {
    paidGenerationEnabled: true,
    env: {},
  });
  assert.equal(noKey.eligible.length, 0);
  assert.equal(noKey.rejected.find((r) => r.model.id === "gemini-omni-video")?.reason, "missing_credentials");

  const enabled = selectForRequirement(registry, { allOf: ["text_to_video"] }, {
    paidGenerationEnabled: true,
    env: { GEMINI_API_KEY: "gk" },
  });
  assert.equal(enabled.eligible.length, 1);
  assert.equal(enabled.eligible[0].provider, "gemini");
  assert.equal(enabled.eligible[0].pricing, "paid");
  assert.equal(enabled.eligible[0].supportsAsyncTasks, true);
});
