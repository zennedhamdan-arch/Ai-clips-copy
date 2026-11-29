import test from "node:test";
import assert from "node:assert/strict";
import type { RegisteredModel } from "@/lib/ai";

// Phase 1 foundation: capability registry + specialist worker contracts.
// Pure, env-injected tests — no network, no DB, no FFmpeg.
const {
  CAPABILITIES,
  buildClipForgeRegistry,
  createModelRegistry,
  evaluateModelAvailability,
  modelRegistry,
  canTransitionTask,
  isTerminalTask,
  selectWorkerProvider,
  WORKER_CAPABILITIES,
} = await import("@/lib/ai");

/** A fully configured deployment (values are dummies; only presence matters). */
const FULL_ENV: Record<string, string | undefined> = {
  GEMINI_API_KEY: "test-gemini",
  GEMINI_TEXT_MODEL: "gemini-2.5-flash",
  OPENROUTER_API_KEY: "test-openrouter",
  GROQ_API_KEY: "test-groq",
  NVIDIA_API_KEY: "test-nvidia",
  OPENAI_API_KEY: "test-openai",
  FISH_API_KEY: "test-fish",
  B2_ENDPOINT: "https://b2.example.com",
  B2_KEY_ID: "test-key-id",
  B2_APPLICATION_KEY: "test-app-key",
};

const EMPTY_ENV: Record<string, string | undefined> = {};

/* ------------------------------------------------------------------ */
/* 1. Capability registry                                              */
/* ------------------------------------------------------------------ */

test("registry: the table covers the existing providers with declared capabilities", () => {
  const models = buildClipForgeRegistry();
  const byId = new Map(models.map((m) => [m.id, m]));

  assert.ok(byId.has("gemini-text") && byId.has("openrouter-text") && byId.has("groq-text") && byId.has("nvidia-text"));
  assert.ok(byId.has("groq-whisper") && byId.has("gemini-tts") && byId.has("openai-tts") && byId.has("fish-tts"));
  assert.ok(byId.has("b2-music-library") && byId.has("freetouse-music"));

  // Capability vocabulary is complete for the Director's planning.
  for (const capability of ["text_generation", "reasoning", "research", "structured_output", "vision", "image_generation", "image_editing", "image_to_video", "text_to_video", "speech_to_text", "text_to_speech", "music_generation", "music_selection"] as const) {
    assert.ok(CAPABILITIES.includes(capability), `capability vocabulary includes ${capability}`);
  }

  const gemini = byId.get("gemini-text") as RegisteredModel;
  assert.ok(gemini.capabilities.includes("text_generation") && gemini.capabilities.includes("structured_output") && gemini.capabilities.includes("research"));
  assert.deepEqual((byId.get("groq-whisper") as RegisteredModel).capabilities, ["speech_to_text"]);
  assert.deepEqual((byId.get("freetouse-music") as RegisteredModel).capabilities, ["music_selection"]);
});

test("registry: only verified providers may claim generation capabilities", () => {
  const models = buildClipForgeRegistry();
  // Phase 3 verified the Gemini image endpoint; Phase 4 verified the Gemini
  // Omni Flash video flow (background submit → poll → retrieve). ONLY those
  // two may claim image/video generation. Music GENERATION is still
  // unverified — it must stay absent (music_selection is the verified one).
  for (const model of models) {
    if (model.capabilities.includes("image_generation")) {
      assert.equal(model.id, "gemini-image", `only the verified provider may claim image_generation`);
      assert.equal(model.pricing, "paid", "the image model is paid — never claimed as free");
    }
    if (model.capabilities.includes("text_to_video")) {
      assert.equal(model.id, "gemini-omni-video", `only the verified provider may claim text_to_video`);
      assert.equal(model.pricing, "paid", "the video model is paid — never claimed as free");
      assert.equal(model.supportsAsyncTasks, true, "video generation is async (submit → poll → retrieve)");
    }
    assert.ok(!model.capabilities.includes("music_generation"), `${model.id} selects music, it does not generate it`);
  }
});

/* ------------------------------------------------------------------ */
/* 2. Correct model selection (capability-aware, order = priority)     */
/* ------------------------------------------------------------------ */

test("selection: structured_output picks the first configured provider in ANALYSIS order", () => {
  const result = modelRegistry.selectModelsFor("structured_output", { env: FULL_ENV });
  assert.deepEqual(
    result.eligible.map((m) => m.id),
    ["gemini-text", "openrouter-text", "groq-text", "nvidia-text"],
    "order mirrors ANALYSIS_PROVIDERS priority (gemini → openrouter → groq → nvidia)",
  );
});

test("selection: each capability resolves to the right specialist model", () => {
  assert.equal(modelRegistry.selectModelFor("speech_to_text", { env: FULL_ENV })?.id, "groq-whisper");
  assert.equal(modelRegistry.selectModelFor("text_to_speech", { env: FULL_ENV })?.id, "gemini-tts", "TTS order: gemini first");
  assert.equal(modelRegistry.selectModelFor("music_selection", { env: FULL_ENV })?.id, "b2-music-library", "music order: b2 first");
  assert.equal(modelRegistry.selectModelFor("research", { env: FULL_ENV })?.id, "gemini-text");
});

/* ------------------------------------------------------------------ */
/* 3. Rejection of incompatible providers                              */
/* ------------------------------------------------------------------ */

test("rejection: a text-only model is never eligible for image_generation", () => {
  const result = modelRegistry.selectModelsFor("image_generation", { env: FULL_ENV });
  assert.equal(result.eligible.length, 0, "no image provider is registered — nothing is faked");
  assert.ok(result.rejected.length >= buildClipForgeRegistry().length);
  const nvidia = result.rejected.find((r) => r.model.id === "nvidia-text");
  assert.equal(nvidia?.reason, "incompatible_capability");
  assert.match(nvidia?.detail ?? "", /does not support image_generation/);
});

test("rejection: a TTS model is never eligible for research, and vice versa", () => {
  const research = modelRegistry.selectModelsFor("research", { env: FULL_ENV });
  for (const rejected of research.rejected) {
    if (["gemini-tts", "openai-tts", "fish-tts", "groq-whisper"].includes(rejected.model.id)) {
      assert.equal(rejected.reason, "incompatible_capability", `${rejected.model.id} must not serve research`);
    }
  }
  const tts = modelRegistry.selectModelsFor("text_to_speech", { env: FULL_ENV });
  const geminiText = tts.rejected.find((r) => r.model.id === "gemini-text");
  assert.equal(geminiText?.reason, "incompatible_capability", "a text model is not a TTS model");
});

test("rejection: video generation never picks a fallback of a different capability", () => {
  const result = modelRegistry.selectModelsFor("image_to_video", { env: FULL_ENV });
  assert.equal(result.eligible.length, 0, "paid gate off → nothing eligible, never a text/image model in disguise");
  // Every model that does NOT support image_to_video is rejected as
  // incompatible (capability boundary holds). The one verified video model
  // is rejected as paid_disabled — an honest gate, not a silent selection.
  for (const r of result.rejected) {
    if (r.model.id === "gemini-omni-video") {
      assert.equal(r.reason, "paid_disabled");
    } else {
      assert.equal(r.reason, "incompatible_capability", `${r.model.id} must not serve image_to_video`);
    }
  }
});

/* ------------------------------------------------------------------ */
/* 4. Provider fallback (skip unconfigured, keep order)                */
/* ------------------------------------------------------------------ */

test("fallback: unconfigured providers are skipped, order preserved", () => {
  const env = { ...FULL_ENV, GEMINI_API_KEY: "", OPENROUTER_API_KEY: "   " };
  const result = modelRegistry.selectModelsFor("structured_output", { env });
  assert.deepEqual(
    result.eligible.map((m) => m.id),
    ["groq-text", "nvidia-text"],
    "gemini (no key) and openrouter (blank key) are skipped",
  );
  const reasons = new Map(result.rejected.map((r) => [r.model.id, r.reason]));
  assert.equal(reasons.get("gemini-text"), "missing_credentials");
  assert.equal(reasons.get("openrouter-text"), "missing_credentials");
});

test("fallback: TTS falls back through gemini → openai → fish as configured", () => {
  const env = { ...FULL_ENV, GEMINI_API_KEY: "", OPENAI_API_KEY: "" };
  const result = modelRegistry.selectModelsFor("text_to_speech", { env });
  assert.deepEqual(result.eligible.map((m) => m.id), ["fish-tts"]);
});

/* ------------------------------------------------------------------ */
/* 5. Missing provider credentials                                     */
/* ------------------------------------------------------------------ */

test("credentials: missing env vars are reported by name, never guessed", () => {
  const result = modelRegistry.selectModelsFor("structured_output", { env: EMPTY_ENV });
  assert.equal(result.eligible.length, 0);
  for (const rejected of result.rejected) {
    if (["gemini-text", "openrouter-text", "groq-text", "nvidia-text"].includes(rejected.model.id)) {
      assert.equal(rejected.reason, "missing_credentials");
      assert.ok(rejected.missingEnv?.length, `${rejected.model.id} lists which env vars are missing`);
      assert.match(rejected.detail, /missing:/);
    }
  }
  // describeAvailability gives the dashboard a per-provider view.
  const availability = modelRegistry.describeAvailability("structured_output", { env: EMPTY_ENV });
  const gemini = availability.find((a) => a.model.id === "gemini-text");
  assert.equal(gemini?.status, "missing_credentials");
  assert.ok((gemini?.missingEnv ?? []).includes("GEMINI_API_KEY"));
});

test("credentials: freetouse needs no key; b2 library needs its bucket credentials", () => {
  const env = { ...EMPTY_ENV, B2_ENDPOINT: "https://b2.example.com", B2_KEY_ID: "k", B2_APPLICATION_KEY: "a" };
  const ready = modelRegistry.selectModelsFor("music_selection", { env }).eligible.map((m) => m.id);
  assert.deepEqual(ready, ["b2-music-library", "freetouse-music"]);
  const none = modelRegistry.selectModelsFor("music_selection", { env: EMPTY_ENV });
  const b2 = none.rejected.find((r) => r.model.id === "b2-music-library");
  assert.equal(b2?.reason, "missing_credentials");
  assert.ok(none.eligible.every((m) => m.id === "freetouse-music"), "freetouse stays available without keys");
});

/* ------------------------------------------------------------------ */
/* 6. Free-first + paid gating                                         */
/* ------------------------------------------------------------------ */

function customRegistry(entries: RegisteredModel[]) {
  return createModelRegistry(entries);
}

const FREE_IMAGE: RegisteredModel = {
  id: "free-image", provider: "freeimg", model: "img-1",
  capabilities: ["image_generation"], requiresEnv: ["FREEIMG_API_KEY"],
  pricing: "free", supportsAsyncTasks: false,
};
const PAID_IMAGE: RegisteredModel = {
  id: "paid-image", provider: "paidimg", model: "img-pro",
  capabilities: ["image_generation", "image_to_video"], requiresEnv: ["PAIDIMG_API_KEY"],
  pricing: "paid", supportsAsyncTasks: true,
};

test("paid gating: paid models are never selected unless explicitly enabled", () => {
  const registry = customRegistry([PAID_IMAGE, FREE_IMAGE]);
  const env = { FREEIMG_API_KEY: "x", PAIDIMG_API_KEY: "y" };

  const disabled = registry.selectModelsFor("image_generation", { env });
  assert.deepEqual(disabled.eligible.map((m) => m.id), ["free-image"]);
  const paid = disabled.rejected.find((r) => r.model.id === "paid-image");
  assert.equal(paid?.reason, "paid_disabled");
  assert.match(paid?.detail ?? "", /PAID_GENERATION_ENABLED/);

  const enabled = registry.selectModelsFor("image_generation", { env, paidGenerationEnabled: true });
  assert.deepEqual(
    enabled.eligible.map((m) => m.id),
    ["paid-image", "free-image"],
    "order preserved when enabled — no re-sorting, no silent free→paid switch",
  );
});

test("paid gating: a paid-only capability with paid disabled reports cannot-proceed", () => {
  const registry = customRegistry([PAID_IMAGE]);
  const result = registry.selectModelsFor("image_generation", { env: { PAIDIMG_API_KEY: "y" } });
  assert.equal(result.eligible.length, 0, "no silent fallback — the Director reports the task cannot proceed");
  assert.equal(result.rejected[0]?.reason, "paid_disabled");
});

test("paid gating: evaluateModelAvailability is the single shared check", () => {
  const env = { FREEIMG_API_KEY: "x", PAIDIMG_API_KEY: "y" };
  assert.equal(evaluateModelAvailability(FREE_IMAGE, { env }), null);
  assert.equal(evaluateModelAvailability(PAID_IMAGE, { env })?.reason, "paid_disabled");
  assert.equal(evaluateModelAvailability(PAID_IMAGE, { env, paidGenerationEnabled: true }), null);
  assert.equal(evaluateModelAvailability(PAID_IMAGE, { env: {} })?.reason, "missing_credentials");
});

test("paid gating: worker assignment for image_generation respects the same rules", () => {
  const registry = customRegistry([PAID_IMAGE, FREE_IMAGE, { ...FREE_IMAGE, id: "free-image-tts", provider: "freeimg", model: "voice", capabilities: ["text_to_speech"] }]);
  const env = { FREEIMG_API_KEY: "x", PAIDIMG_API_KEY: "y" };

  const disabled = selectWorkerProvider("image_generation", registry, { env });
  assert.deepEqual(disabled.eligible.map((m) => m.id), ["free-image"]);

  const enabled = selectWorkerProvider("image_generation", registry, { env, paidGenerationEnabled: true });
  assert.deepEqual(enabled.eligible.map((m) => m.id), ["paid-image", "free-image"]);

  // TTS models never leak into image generation even when every key is set.
  assert.ok(disabled.rejected.some((r) => r.model.id === "free-image-tts" && r.reason === "incompatible_capability"));
});

/* ------------------------------------------------------------------ */
/* 7. Specialist worker contracts → capability-aware assignment        */
/* ------------------------------------------------------------------ */

test("workers: research needs research+structured_output; TTS/music models are excluded", () => {
  const selection = selectWorkerProvider("research", modelRegistry, { env: FULL_ENV });
  assert.deepEqual(selection.eligible.map((m) => m.id), ["gemini-text", "openrouter-text", "groq-text", "nvidia-text"]);
  const rejectedIds = new Set(selection.rejected.map((r) => r.model.id));
  for (const id of ["groq-whisper", "gemini-tts", "openai-tts", "fish-tts", "b2-music-library", "freetouse-music"]) {
    assert.ok(rejectedIds.has(id), `${id} must not serve research`);
  }
});

test("workers: video_generation requires an async video capability (anyOf)", () => {
  assert.deepEqual(WORKER_CAPABILITIES.video_generation.anyOf, ["image_to_video", "text_to_video"]);
  const selection = selectWorkerProvider("video_generation", modelRegistry, { env: FULL_ENV });
  assert.equal(selection.eligible.length, 0, "no video provider registered yet — honest unavailable");
  assert.ok(selection.rejected.length >= 1);
});

test("workers: voice and music resolve through the audio provider order", () => {
  const env = { ...FULL_ENV, GEMINI_API_KEY: "" };
  const voice = selectWorkerProvider("voice", modelRegistry, { env });
  assert.deepEqual(voice.eligible.map((m) => m.id), ["openai-tts", "fish-tts"], "gemini TTS unconfigured → openai then fish");
  const music = selectWorkerProvider("music", modelRegistry, { env: FULL_ENV });
  assert.deepEqual(music.eligible.map((m) => m.id), ["b2-music-library", "freetouse-music"]);
});

test("workers: a worker with no configured provider returns empty eligible + reasons", () => {
  const selection = selectWorkerProvider("scriptwriter", modelRegistry, { env: EMPTY_ENV });
  assert.equal(selection.eligible.length, 0);
  assert.ok(selection.rejected.length > 0);
  assert.ok(selection.rejected.every((r) => r.reason === "incompatible_capability" || r.reason === "missing_credentials"));
});

/* ------------------------------------------------------------------ */
/* 8. Task state machine (workflow engine groundwork)                  */
/* ------------------------------------------------------------------ */

test("tasks: the state machine allows the documented transitions and nothing else", () => {
  assert.ok(canTransitionTask("pending", "assigned"));
  assert.ok(canTransitionTask("assigned", "running"));
  assert.ok(canTransitionTask("assigned", "waiting_for_provider"));
  assert.ok(canTransitionTask("running", "validating"));
  assert.ok(canTransitionTask("running", "waiting_for_provider"), "async providers move to waiting_for_provider mid-run");
  assert.ok(canTransitionTask("waiting_for_provider", "running"));
  assert.ok(canTransitionTask("validating", "completed"));
  assert.ok(canTransitionTask("validating", "retrying"), "QC can request a correction");
  assert.ok(canTransitionTask("failed", "retrying"));
  assert.ok(canTransitionTask("retrying", "assigned"));
  assert.ok(canTransitionTask("pending", "cancelled"));

  assert.ok(!canTransitionTask("pending", "completed"), "no skipping straight to done");
  assert.ok(!canTransitionTask("pending", "running"));
  assert.ok(!canTransitionTask("completed", "running"), "terminal states never re-open");
  assert.ok(!canTransitionTask("completed", "cancelled"));
  assert.ok(!canTransitionTask("cancelled", "pending"));
  assert.ok(!canTransitionTask("running", "completed"), "output must pass validating first");

  assert.ok(isTerminalTask("completed") && isTerminalTask("cancelled"));
  assert.ok(!isTerminalTask("running") && !isTerminalTask("failed"));
});
