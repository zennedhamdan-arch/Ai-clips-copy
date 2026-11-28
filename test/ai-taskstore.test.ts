import test from "node:test";
import assert from "node:assert/strict";

const { taskRowsFromSnapshot, taskSlug, WorkflowEngine } = await import("@/lib/ai");
import type { EngineTask, WorkflowSnapshot } from "@/lib/ai";

function makeTask(overrides: Partial<EngineTask> = {}): EngineTask {
  return {
    id: overrides.id ?? "task_job_t_transcribe",
    jobId: "job_t",
    workerRole: "engine",
    provider: null,
    model: null,
    inputRefs: [],
    outputRefs: [],
    status: "pending",
    attempts: 0,
    error: null,
    estimatedCostUsd: null,
    actualCostUsd: null,
    idempotencyKey: "ik",
    maxAttempts: 2,
    dependsOn: [],
    ...overrides,
  };
}

function makeSnapshot(tasks: EngineTask[], extras: Partial<WorkflowSnapshot> = {}): WorkflowSnapshot {
  const now = new Date().toISOString();
  return {
    version: 1,
    jobId: "job_t",
    budgetUsd: null,
    spentUsd: 0,
    cancelled: false,
    tasks: tasks.map((t) => ({ ...t, createdAt: t.createdAt ?? now, updatedAt: t.updatedAt ?? now })),
    ...extras,
  };
}

test("taskstore: taskSlug strips the job prefix", () => {
  assert.equal(taskSlug("task_job_abc_script", "job_abc"), "script");
  assert.equal(taskSlug("foreign-id", "job_abc"), "foreign-id", "unknown shape falls back to the raw id");
});

test("taskstore: snapshot → rows mapping is complete and idempotent-safe", () => {
  const snapshot = makeSnapshot([
    makeTask({ id: "task_job_t_transcribe", status: "completed", attempts: 1, provider: "groq", model: "whisper-large-v3", outputRefs: ["t.json"] }),
    makeTask({ id: "task_job_t_script", status: "failed", attempts: 2, error: "boom", optional: true, paid: true, dependsOn: ["task_job_t_transcribe"] }),
  ]);
  const rows = taskRowsFromSnapshot(snapshot);
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.id, "task_job_t_transcribe");
  assert.equal(a.jobId, "job_t");
  assert.equal(a.slug, "transcribe");
  assert.equal(a.status, "completed");
  assert.equal(a.attempts, 1);
  assert.equal(a.provider, "groq");
  assert.equal(b.slug, "script");
  assert.equal(b.optional, true);
  assert.equal(b.paid, true);
  assert.equal(b.error, "boom");
  assert.deepEqual(b.dependsOn, ["task_job_t_transcribe"]);
  // Idempotency: mapping the same snapshot twice yields identical primary keys.
  const again = taskRowsFromSnapshot(snapshot);
  assert.deepEqual(again.map((r) => r.id), rows.map((r) => r.id));
});

test("checkpoint: snapshot → restore preserves states, spend, budget and cancel flag", async () => {
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "task_job_t_a", paid: true }),
      makeTask({ id: "task_job_t_b", dependsOn: ["task_job_t_a"] }),
    ],
    "job_t",
    { budgetUsd: 2.0 },
  );
  // Advance a little: complete a, spend money.
  const result = engine.snapshot();
  result.spentUsd = 1.25;
  result.tasks = result.tasks.map((t) =>
    t.id === "task_job_t_a" ? { ...t, status: "completed", outputRefs: ["a.bin"], actualCostUsd: 1.25 } : t,
  );

  const restored = WorkflowEngine.restore(result);
  const snap = restored.snapshot();
  assert.equal(snap.jobId, "job_t");
  assert.equal(snap.spentUsd, 1.25, "spent budget survives the round-trip");
  assert.equal(snap.budgetUsd, 2.0, "budget cap survives the round-trip");
  assert.equal(snap.cancelled, false);
  assert.equal(snap.tasks.find((t) => t.id === "task_job_t_a")?.status, "completed");
  assert.equal(snap.tasks.find((t) => t.id === "task_job_t_b")?.status, "pending");

  // And the restored engine can keep running: b executes, a does not re-run.
  let aRuns = 0;
  let bRuns = 0;
  await restored.run(async (task) => {
    if (task.id === "task_job_t_a") aRuns += 1;
    if (task.id === "task_job_t_b") bRuns += 1;
    return { outputRefs: [task.id] };
  });
  assert.equal(aRuns, 0, "completed task is not re-executed after restore");
  assert.equal(bRuns, 1, "pending task continues after restore");
});

test("checkpoint: cancel flag survives the round-trip", () => {
  const engine = new WorkflowEngine([makeTask({ id: "task_job_t_a" })], "job_t");
  engine.cancel();
  const snapshot = engine.snapshot();
  assert.equal(snapshot.cancelled, true);
  const restored = WorkflowEngine.restore(snapshot);
  assert.equal(restored.snapshot().cancelled, true);
});
