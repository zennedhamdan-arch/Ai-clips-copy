import test from "node:test";
import assert from "node:assert/strict";

const { deriveProductionTasks } = await import("@/lib/ai");
import type { EngineTask } from "@/lib/ai";

const jobId = "job_t";
const statusOf = (tasks: EngineTask[], slug: string) => tasks.find((t) => t.id === `task_${jobId}_${slug}`);

const baseFacts = {
  stage: "selecting",
  status: "processing",
  error: null,
  assetSources: null,
  hasMusic: false,
  hasTranscript: true,
};

test("production: clips mid-selecting — past completed, current running, future pending", () => {
  const tasks = deriveProductionTasks(jobId, "clips", baseFacts);
  assert.equal(statusOf(tasks, "transcribe")?.status, "completed");
  assert.equal(statusOf(tasks, "discover")?.status, "completed");
  assert.equal(statusOf(tasks, "select")?.status, "running");
  assert.equal(statusOf(tasks, "render")?.status, "pending");
  assert.equal(statusOf(tasks, "finalize")?.status, "pending");
  // Real provider/model names (no secrets) on the completed transcribe task.
  assert.equal(statusOf(tasks, "transcribe")?.provider, "groq");
});

test("production: clips terminal — all completed", () => {
  const tasks = deriveProductionTasks(jobId, "clips", { ...baseFacts, stage: "done", status: "completed" });
  assert.ok(tasks.every((t) => t.status === "completed"), tasks.map((t) => `${t.id}:${t.status}`).join(","));
});

test("production: documentary assets stage — upstream done, images running, downstream pending", () => {
  const facts = { ...baseFacts, stage: "assets", assetSources: ["procedural", "procedural"] };
  const tasks = deriveProductionTasks(jobId, "documentary", facts);
  assert.equal(statusOf(tasks, "research")?.status, "completed");
  assert.equal(statusOf(tasks, "script")?.status, "completed");
  assert.equal(statusOf(tasks, "scene_plan")?.status, "completed");
  assert.equal(statusOf(tasks, "images")?.status, "running");
  assert.equal(statusOf(tasks, "narration")?.status, "pending");
  assert.equal(statusOf(tasks, "render")?.status, "pending");
  // fact-check is optional and never run by the pipeline — honestly cancelled.
  assert.equal(statusOf(tasks, "factcheck")?.status, "cancelled");
  assert.equal(statusOf(tasks, "factcheck")?.error, "not_run_in_this_deployment");
});

test("production: documentary terminal with generated video — images completed, no fakes", () => {
  const facts = {
    ...baseFacts,
    stage: "done",
    status: "completed",
    assetSources: ["procedural", "generated_video", "generated"],
    hasMusic: true,
  };
  const tasks = deriveProductionTasks(jobId, "documentary", facts);
  assert.equal(statusOf(tasks, "images")?.status, "completed");
  assert.equal(statusOf(tasks, "images")?.provider, "gemini");
  assert.equal(statusOf(tasks, "music")?.status, "completed");
  assert.equal(statusOf(tasks, "narration")?.status, "completed");
  assert.equal(statusOf(tasks, "render")?.status, "completed");
  assert.equal(statusOf(tasks, "finalize")?.status, "completed");
  assert.equal(statusOf(tasks, "factcheck")?.status, "cancelled");
});

test("production: documentary terminal all-procedural — images honestly cancelled (procedural_fallback)", () => {
  const facts = {
    ...baseFacts,
    stage: "done",
    status: "completed",
    assetSources: ["procedural", "procedural", "procedural"],
    hasMusic: false,
  };
  const tasks = deriveProductionTasks(jobId, "documentary", facts);
  assert.equal(statusOf(tasks, "images")?.status, "cancelled");
  assert.equal(statusOf(tasks, "images")?.error, "procedural_fallback");
  assert.equal(statusOf(tasks, "music")?.status, "cancelled", "no music source → cancelled, not faked completed");
  assert.equal(statusOf(tasks, "music")?.error, "no_music_selected");
});

test("production: failed job — current stage failed with the job error, downstream pending", () => {
  const facts = { ...baseFacts, stage: "writing", status: "failed", error: "LLM returned invalid script" };
  const tasks = deriveProductionTasks(jobId, "movie_explainer", facts);
  assert.equal(statusOf(tasks, "story")?.status, "completed");
  const script = statusOf(tasks, "script");
  assert.equal(script?.status, "failed");
  assert.equal(script?.error, "LLM returned invalid script");
  assert.equal(statusOf(tasks, "narration")?.status, "pending");
  assert.equal(statusOf(tasks, "render")?.status, "pending");
  // Movie transcribe has no dedicated stage — transcript present ⇒ completed.
  assert.equal(statusOf(tasks, "transcribe")?.status, "completed");
});

test("production: unknown stage → everything pending (honest, no guessing)", () => {
  const tasks = deriveProductionTasks(jobId, "clips", { ...baseFacts, stage: "brand_new_stage" });
  assert.ok(tasks.every((t) => t.status === "pending" || t.status === "cancelled"));
});

test("production: stable idempotent task ids across derivations", () => {
  const a = deriveProductionTasks(jobId, "documentary", baseFacts);
  const b = deriveProductionTasks(jobId, "documentary", { ...baseFacts, stage: "done", status: "completed" });
  assert.deepEqual(
    a.map((t) => t.id),
    b.map((t) => t.id),
    "same job → same task ids (checkpoint rows are upserted, never duplicated)",
  );
});
