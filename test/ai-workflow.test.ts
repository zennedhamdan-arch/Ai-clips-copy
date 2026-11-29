import test from "node:test";
import assert from "node:assert/strict";
import type { EngineTask, TaskExecutor } from "@/lib/ai";

const { WorkflowEngine } = await import("@/lib/ai");

let seq = 0;
function makeTask(overrides: Partial<EngineTask> = {}): EngineTask {
  seq += 1;
  return {
    id: overrides.id ?? `t${seq}`,
    jobId: "job_test",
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
    idempotencyKey: overrides.id ?? `ik${seq}`,
    maxAttempts: 3,
    dependsOn: [],
    ...overrides,
  };
}

const ok: TaskExecutor = async () => ({ outputRefs: ["out"] });

test("engine: runs a linear chain in dependency order", async () => {
  const order: string[] = [];
  const exec = (slug: string): TaskExecutor => async () => {
    order.push(slug);
    return { outputRefs: [`${slug}.bin`] };
  };
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "a" }),
      makeTask({ id: "b", dependsOn: ["a"] }),
      makeTask({ id: "c", dependsOn: ["b"] }),
    ],
    "job_test",
  );
  const result = await engine.run(async (task) => {
    const slug = task.id;
    order.push(slug);
    return { outputRefs: [`${slug}.bin`] };
  });
  void exec;
  assert.equal(result.completed, true);
  assert.deepEqual(order, ["a", "b", "c"]);
  assert.deepEqual(result.outputRefs, ["a.bin", "b.bin", "c.bin"]);
  assert.ok(result.tasks.every((t) => t.status === "completed"));
});

test("engine: diamond — a dependent waits for ALL of its dependencies", async () => {
  const started: string[] = [];
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "a" }),
      makeTask({ id: "b", dependsOn: ["a"] }),
      makeTask({ id: "c", dependsOn: ["a"] }),
      makeTask({ id: "d", dependsOn: ["b", "c"] }),
    ],
    "job_test",
  );
  await engine.run(async (task) => {
    started.push(task.id);
    return { outputRefs: [] };
  });
  assert.equal(started[0], "a");
  assert.equal(started[3], "d", "d only starts after b and c");
});

test("engine: bounded retry — retryable failures retry up to maxAttempts", async () => {
  let calls = 0;
  const flaky: TaskExecutor = async () => {
    calls += 1;
    if (calls < 3) {
      const err = new Error("transient");
      (err as { retryable?: boolean }).retryable = true;
      throw err;
    }
    return { outputRefs: ["ok"] };
  };
  const engine = new WorkflowEngine([makeTask({ id: "a", maxAttempts: 3 })], "job_test");
  const result = await engine.run(flaky);
  assert.equal(result.completed, true);
  assert.equal(calls, 3, "two failures then success");
  assert.equal(result.tasks[0].attempts, 3);
});

test("engine: non-retryable failure stops immediately (no endless retry)", async () => {
  let calls = 0;
  const bad: TaskExecutor = async () => {
    calls += 1;
    throw new Error("permanent bad schema");
  };
  const engine = new WorkflowEngine([makeTask({ id: "a", maxAttempts: 3 })], "job_test");
  const result = await engine.run(bad);
  assert.equal(result.completed, false);
  assert.equal(calls, 1, "non-retryable → exactly one attempt");
  assert.equal(result.tasks[0].status, "failed");
  assert.deepEqual(result.blocked, [{ id: "a", reason: "permanent bad schema" }]);
});

test("engine: a failed non-optional dependency blocks its dependents", async () => {
  let ranDependent = false;
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "a" }),
      makeTask({ id: "b", dependsOn: ["a"] }),
    ],
    "job_test",
  );
  const result = await engine.run(async (task) => {
    if (task.id === "a") throw new Error("a broke");
    ranDependent = true;
    return { outputRefs: [] };
  });
  assert.equal(result.completed, false);
  assert.equal(ranDependent, false, "b never started because a failed");
  assert.equal(result.tasks.find((t) => t.id === "b")?.status, "pending");
});

test("engine: a failed OPTIONAL dependency does NOT block dependents (documentary fallback)", async () => {
  const order: string[] = [];
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "images", optional: true }),
      makeTask({ id: "render", dependsOn: ["images"] }),
    ],
    "job_test",
  );
  const result = await engine.run(async (task) => {
    order.push(task.id);
    if (task.id === "images") throw new Error("no image provider");
    return { outputRefs: ["render.mp4"] };
  });
  assert.equal(result.completed, true, "production completes with the fallback");
  assert.deepEqual(order, ["images", "render"]);
  assert.equal(result.tasks.find((t) => t.id === "images")?.status, "failed");
  assert.equal(result.tasks.find((t) => t.id === "render")?.status, "completed");
  assert.deepEqual(result.outputRefs, ["render.mp4"]);
});

test("engine: checkpoint — restoring a snapshot never re-runs completed tasks", async () => {
  let aRuns = 0;
  let bRuns = 0;
  const exec: TaskExecutor = async (task) => {
    if (task.id === "a") aRuns += 1;
    if (task.id === "b") bRuns += 1;
    return { outputRefs: [task.id] };
  };
  const first = new WorkflowEngine(
    [makeTask({ id: "a" }), makeTask({ id: "b", dependsOn: ["a"] })],
    "job_test",
  );
  // Simulate an interruption right after task a by restoring a snapshot where
  // a is completed and b is pending.
  const snapshot = first.snapshot();
  snapshot.tasks = snapshot.tasks.map((t) =>
    t.id === "a" ? { ...t, status: "completed", outputRefs: ["a.bin"] } : t,
  );
  const restored = WorkflowEngine.restore(snapshot);
  const result = await restored.run(exec);
  assert.equal(result.completed, true);
  assert.equal(aRuns, 0, "completed task a is NOT re-executed (idempotent resume)");
  assert.equal(bRuns, 1);
});

test("engine: cancellation stops pending work", async () => {
  const engine = new WorkflowEngine(
    [makeTask({ id: "a" }), makeTask({ id: "b", dependsOn: ["a"] })],
    "job_test",
  );
  engine.cancel();
  const result = await engine.run(ok);
  assert.equal(result.cancelled, true);
  assert.ok(result.tasks.every((t) => t.status === "pending"));
});

test("engine: budget — paid work stops once the budget is spent, free work continues", async () => {
  const engine = new WorkflowEngine(
    [
      makeTask({ id: "paid1", paid: true }),
      makeTask({ id: "paid2", paid: true, dependsOn: ["paid1"] }),
      makeTask({ id: "free", paid: false, dependsOn: ["paid1"] }),
    ],
    "job_test",
    { budgetUsd: 1.0 },
  );
  await engine.run(async (task) => {
    if (task.id === "paid1") return { outputRefs: [], costUsd: 1.0 };
    return { outputRefs: [] };
  });
  const byId = Object.fromEntries(engine.snapshot().tasks.map((t) => [t.id, t.status]));
  assert.equal(byId.paid1, "completed");
  assert.equal(byId.paid2, "cancelled", "second paid task blocked by budget");
  assert.equal(byId.free, "completed", "free work continues after the budget is spent");
});

test("engine: async provider — bounded polling completes within one run when allowed", async () => {
  let polls = 0;
  const engine = new WorkflowEngine([makeTask({ id: "video" })], "job_test", { maxPollIterations: 3 });
  const result = await engine.run(
    async () => ({ outputRefs: [], providerTaskId: "prov_123" }),
    async () => {
      polls += 1;
      if (polls < 2) return { done: false, failed: false };
      return { done: true, failed: false, outputRefs: ["video.mp4"] };
    },
  );
  assert.equal(result.completed, true);
  assert.deepEqual(result.outputRefs, ["video.mp4"]);
  assert.equal(result.tasks[0].providerTaskId, null, "cleared after completion");
});

test("engine: async provider — polling is iteration-bounded (never blocks); resume via restore", async () => {
  const neverDone = async () => ({ done: false, failed: false });
  const first = new WorkflowEngine([makeTask({ id: "video" })], "job_test"); // default: 1 poll iteration
  const started = Date.now();
  const parked = await first.run(async () => ({ outputRefs: [], providerTaskId: "prov_123" }), neverDone);
  assert.ok(Date.now() - started < 1000, "run returns promptly — it never blocks on the provider");
  assert.equal(parked.completed, false);
  assert.equal(parked.tasks[0].status, "waiting_for_provider");
  assert.equal(parked.tasks[0].providerTaskId, "prov_123");

  // Later (e.g. after a restart): restore the checkpoint, the provider is done.
  const restored = WorkflowEngine.restore(first.snapshot());
  const done = await restored.run(async () => {
    throw new Error("video task must not be re-executed");
  }, async () => ({ done: true, failed: false, outputRefs: ["video.mp4"] }));
  assert.equal(done.completed, true);
  assert.deepEqual(done.outputRefs, ["video.mp4"]);
});

test("engine: snapshot round-trips the full plan state", () => {
  const engine = new WorkflowEngine(
    [makeTask({ id: "a" }), makeTask({ id: "b", dependsOn: ["a"] })],
    "job_test",
  );
  const snapshot = engine.snapshot();
  assert.equal(snapshot.version, 1);
  assert.equal(snapshot.jobId, "job_test");
  assert.equal(snapshot.tasks.length, 2);
  const restored = WorkflowEngine.restore(snapshot);
  assert.deepEqual(restored.snapshot().tasks.map((t) => t.id), ["a", "b"]);
});
