import test from "node:test";
import assert from "node:assert/strict";

const {
  createDirector,
  buildClipForgeRegistry,
  createModelRegistry,
  buildProductionPlan,
  selectForRequirement,
} = await import("@/lib/ai");
import type { ModelRegistry, RegisteredModel, TaskExecutor } from "@/lib/ai";

const env = {
  GEMINI_API_KEY: "gk_test",
  GEMINI_TEXT_MODEL: "gemini-2.5-flash",
  OPENROUTER_API_KEY: "or_test",
  GROQ_API_KEY: "gq_test",
};

const standardRegistry: ModelRegistry = createModelRegistry(buildClipForgeRegistry());

const paidTextModel: RegisteredModel = {
  id: "gemini-text-paid",
  provider: "gemini",
  model: "gemini-2.5-pro-paid",
  capabilities: ["text_generation", "structured_output"],
  requiresEnv: ["GEMINI_API_KEY"],
  pricing: "paid",
  supportsAsyncTasks: false,
};

const paidTtsModel: RegisteredModel = {
  id: "gemini-tts-paid",
  provider: "gemini",
  model: "gemini-tts-paid",
  capabilities: ["text_to_speech"],
  requiresEnv: ["GEMINI_API_KEY"],
  pricing: "paid",
  supportsAsyncTasks: false,
};

test("director: plans the correct per-mode task graph with stable ids", () => {
  const d = createDirector({ env });
  const modes = ["clips", "movie_explainer", "documentary"] as const;
  const expectedCounts: Record<string, number> = { clips: 5, movie_explainer: 8, documentary: 9 };
  for (const mode of modes) {
    const report = d.planProduction({ id: "job_test", mode });
    assert.equal(report.assignments.length, expectedCounts[mode], `${mode} task count`);
    const expected = buildProductionPlan("job_test", mode);
    assert.deepEqual(
      report.assignments.map((a) => a.taskId),
      expected.map((t) => t.id),
      `${mode}: task ids match the plan`,
    );
    // Stable, idempotent task ids across repeated planning.
    const again = d.planProduction({ id: "job_test", mode });
    assert.deepEqual(
      again.assignments.map((a) => a.taskId),
      report.assignments.map((a) => a.taskId),
      `${mode}: task ids are stable across plans`,
    );
    for (const a of report.assignments) {
      assert.equal(a.taskId, `task_job_test_${a.slug}`);
      assert.ok(a.title.length > 0);
      assert.ok(a.stage.length > 0);
    }
  }
});

test("director: provider selection is registry-ordered and honest about pricing", () => {
  const { eligible } = selectForRequirement(standardRegistry, { allOf: ["research", "structured_output"] }, {
    paidGenerationEnabled: false,
    env,
  });
  assert.ok(eligible.length >= 1);
  assert.equal(eligible[0].provider, "gemini", "first in the analysis provider order");
  assert.notEqual(eligible[0].pricing, "paid");
});

test("director: paid gating — disabled excludes paid models, enabled includes them (no silent fallback either way)", () => {
  const registry = createModelRegistry([paidTextModel, ...buildClipForgeRegistry()]);

  const off = selectForRequirement(registry, { allOf: ["text_generation"] }, {
    paidGenerationEnabled: false,
    env,
  });
  assert.equal(off.eligible[0]?.id, "gemini-text", "free/unknown model chosen when paid is disabled");
  assert.ok(
    off.rejected.some((r) => r.model.id === "gemini-text-paid" && r.reason === "paid_disabled"),
    "the paid model is rejected with a reason — never silently skipped",
  );

  const on = selectForRequirement(registry, { allOf: ["text_generation"] }, {
    paidGenerationEnabled: true,
    env,
  });
  assert.equal(on.eligible[0]?.id, "gemini-text-paid", "paid model eligible when explicitly enabled");
});

test("director: paid generation disabled → no paid assignment anywhere in a plan", () => {
  const registry = createModelRegistry([paidTextModel, paidTtsModel, ...buildClipForgeRegistry()]);
  const d = createDirector({ registry, env, paidGenerationEnabled: false });
  for (const mode of ["clips", "movie_explainer", "documentary"] as const) {
    const report = d.planProduction({ id: `job_${mode}`, mode });
    for (const a of report.assignments) {
      assert.equal(a.paid, false, `${mode}/${a.slug} must not be assigned paid while disabled`);
    }
  }
});

test("director: all AI tasks resolve with configured credentials — paid image task gated honestly", () => {
  // Default: paid generation disabled. Every non-paid AI task resolves; the
  // documentary images task (paid Gemini image model) is reported honestly
  // as paid_disabled and optional — never a silent fake worker.
  const d = createDirector({ env });
  for (const mode of ["clips", "movie_explainer", "documentary"] as const) {
    const report = d.planProduction({ id: `job_ok_${mode}`, mode });
    const aiTasks = report.assignments.filter((a) => !a.local);
    assert.ok(aiTasks.length >= 3, `${mode} has AI tasks`);
    for (const a of aiTasks) {
      if (a.slug === "images") continue; // covered by the paid-gate assertions below
      assert.equal(a.unavailableReason, null, `${mode}/${a.slug}: ${a.unavailableReason ?? ""}`);
      assert.ok(a.provider, `${mode}/${a.slug} has a provider`);
      assert.ok(a.model, `${mode}/${a.slug} has a model`);
    }
  }
  const doc = d.planProduction({ id: "job_gap", mode: "documentary" });
  const images = doc.assignments.find((a) => a.slug === "images");
  assert.equal(images?.unavailableReason, "paid_generation_disabled", "paid image model is gated when PAID_GENERATION_ENABLED is off");
  assert.equal(images?.optional, true);
  assert.ok(doc.unavailable.some((u) => u.slug === "images"));

  // With paid generation explicitly enabled, the image task resolves to the
  // verified Gemini provider (and is flagged paid, for the budget).
  const dPaid = createDirector({ env, paidGenerationEnabled: true });
  const docPaid = dPaid.planProduction({ id: "job_paidimg", mode: "documentary" });
  const imagesPaid = docPaid.assignments.find((a) => a.slug === "images");
  assert.equal(imagesPaid?.unavailableReason, null, "paid enabled → image task resolves");
  assert.equal(imagesPaid?.provider, "gemini");
  assert.equal(imagesPaid?.paid, true);
});

test("director: missing credentials → deterministic unavailable reason (no silent failure)", () => {
  const d = createDirector({ env: {} }); // nothing configured
  const report = d.planProduction({ id: "job_nocred", mode: "clips" });
  const transcribe = report.assignments.find((a) => a.slug === "transcribe");
  assert.ok(transcribe, "clips plan includes transcribe");
  assert.equal(transcribe.unavailableReason, "missing_credentials");
  assert.equal(transcribe.provider, null);
  assert.equal(transcribe.optional, false);
  // And the report lists it as unavailable (honest planning output).
  assert.ok(report.unavailable.some((u) => u.slug === "transcribe"));
});

test("director: runProduction routes every slug, completes a full clips production", async () => {
  const d = createDirector({ env });
  const { report, result } = await d.runProduction(
    { id: "job_exec", mode: "clips" },
    {
      transcribe: async () => ({ outputRefs: ["t.json"] }),
      discover: async () => ({ outputRefs: ["shots.json"] }),
      select: async () => ({ outputRefs: ["seg.json"] }),
      render: async () => ({ outputRefs: ["clip.mp4"] }),
      finalize: async () => ({ outputRefs: ["clip.mp4"] }),
    } satisfies Record<string, TaskExecutor>,
  );
  assert.equal(result.completed, true);
  assert.ok(result.outputRefs.includes("clip.mp4"));
  assert.ok(report.engineTasks.length >= 5);
  for (const t of result.tasks) assert.equal(t.status, "completed", `${t.id} → ${t.status}: ${t.error ?? ""}`);
});

test("director: missing executor for a slug → hard error, never a silent no-op", async () => {
  const d = createDirector({ env });
  const { result } = await d.runProduction(
    { id: "job_exec2", mode: "clips" },
    {
      transcribe: async () => ({ outputRefs: ["t.json"] }),
      // discover/select/render/finalize deliberately missing
    } satisfies Record<string, TaskExecutor>,
  );
  assert.equal(result.completed, false);
  const failed = result.tasks.filter((t) => t.status === "failed");
  assert.ok(failed.length >= 1, "missing executor surfaces as a failed task");
  assert.ok(failed.some((t) => t.error?.includes("No executor registered")));
});

test("director: optional failure → production completes with the fallback", async () => {
  const d = createDirector({ env });
  const { result } = await d.runProduction(
    { id: "job_opt", mode: "movie_explainer" },
    {
      transcribe: async () => ({ outputRefs: ["t.json"] }),
      story: async () => ({ outputRefs: ["story.json"] }),
      script: async () => ({ outputRefs: ["script.json"] }),
      scenes: async () => ({ outputRefs: ["scenes.json"] }),
      narration: async () => ({ outputRefs: ["narration.mp3"] }),
      music: async () => {
        throw new Error("no music source configured");
      },
      render: async () => ({ outputRefs: ["v.mp4"] }),
      finalize: async () => ({ outputRefs: ["v.mp4"] }),
    } satisfies Record<string, TaskExecutor>,
  );
  assert.equal(result.completed, true, "optional music failure must not sink the production");
  const music = result.tasks.find((t) => t.id === "task_job_opt_music");
  assert.equal(music?.status, "failed");
  const render = result.tasks.find((t) => t.id === "task_job_opt_render");
  assert.equal(render?.status, "completed");
});

test("director: cost is tracked in the run result", async () => {
  const d = createDirector({ env });
  const { result } = await d.runProduction(
    { id: "job_cost", mode: "clips" },
    {
      transcribe: async () => ({ outputRefs: ["t.json"], costUsd: 0.01 }),
      discover: async () => ({ outputRefs: ["shots.json"] }),
      select: async () => ({ outputRefs: ["seg.json"], costUsd: 0.02 }),
      render: async () => ({ outputRefs: ["clip.mp4"] }),
      finalize: async () => ({ outputRefs: ["clip.mp4"] }),
    } satisfies Record<string, TaskExecutor>,
  );
  assert.equal(result.completed, true);
  assert.ok(Math.abs(result.totalCostUsd - 0.03) < 1e-9, `totalCostUsd ${result.totalCostUsd}`);
});

test("director: budget hard-stop — paid work stops, free work continues", async () => {
  // Custom registry: paid text model + paid TTS model first (explicit enable).
  const registry = createModelRegistry([paidTextModel, paidTtsModel, ...buildClipForgeRegistry()]);
  const d = createDirector({ registry, env, paidGenerationEnabled: true, budgetUsd: 0.0001 });
  const { report, result } = await d.runProduction(
    { id: "job_paid", mode: "movie_explainer" },
    {
      transcribe: async () => ({ outputRefs: ["t.json"] }),
      story: async () => ({ outputRefs: ["story.json"] }),
      script: async () => ({ outputRefs: ["script.json"], costUsd: 0.5 }),
      scenes: async () => ({ outputRefs: ["scenes.json"] }),
      narration: async () => ({ outputRefs: ["narration.mp3"] }),
      music: async () => ({ outputRefs: [] }),
      render: async () => ({ outputRefs: ["v.mp4"] }),
      finalize: async () => ({ outputRefs: ["v.mp4"] }),
    } satisfies Record<string, TaskExecutor>,
  );
  const status = (slug: string) => result.tasks.find((t) => t.id === `task_job_paid_${slug}`)?.status;

  assert.equal(report.assignments.find((a) => a.slug === "script")?.paid, true, "paid model assigned to script");
  assert.equal(report.assignments.find((a) => a.slug === "narration")?.paid, true, "paid model assigned to narration");
  assert.equal(result.budgetExceeded, true);
  // Invariant: the spending task completes; the next PAID task (scenes →
  // paid text model) is hard-stopped; everything that can no longer run
  // (its transitive dependents) is cascade-cancelled; independent free work
  // (transcribe, story) completes. No task is left dangling pending.
  assert.equal(status("script"), "completed", "the spending task itself completes");
  assert.equal(status("scenes"), "cancelled", "paid assignment hard-stopped by the budget");
  for (const slug of ["narration", "music", "render", "finalize"]) {
    assert.equal(status(slug), "cancelled", `${slug} cascade-cancelled (depends on the stopped task)`);
  }
  for (const slug of ["transcribe", "story"]) {
    assert.equal(status(slug), "completed", `${slug} (independent free work) continues after the budget stop`);
  }
  assert.ok(result.tasks.every((t) => ["completed", "cancelled", "failed"].includes(t.status)), "no task left pending");
  assert.equal(result.completed, true, "cancelled (budget) is a resting state, not a failure");
  assert.ok(result.totalCostUsd >= 0.5);
});
