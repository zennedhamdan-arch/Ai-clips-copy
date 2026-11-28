/**
 * ClipForge AI — production workflow engine.
 *
 * A small, PURE task-graph executor (no I/O, no timers, no DB). The AI
 * Director (./director.ts) plans a production as a set of dependent tasks
 * and hands them here; the engine enforces:
 *
 *  - task dependencies (a task starts only after its dependencies complete;
 *    an `optional` dependency that cannot proceed does not block the rest);
 *  - the documented state machine (pending → assigned → running →
 *    validating → completed; failed / retrying / cancelled /
 *    waiting_for_provider) with legal-transition checks;
 *  - bounded retries (attempts never exceed maxAttempts) — a retry reuses
 *    the SAME task id and output slot, so re-running a production never
 *    creates duplicate assets or duplicate provider work (idempotency);
 *  - checkpoint/restore (the whole plan state is a serializable snapshot);
 *  - cancellation;
 *  - budget control: once the accumulated cost reaches the budget, tasks
 *    with a cost stop being scheduled (free work may continue).
 *
 * Long-running provider jobs use the async path: the executor returns a
 * provider task id and the engine parks the task in waiting_for_provider;
 * an optional `poll` callback (or a later restored run) advances it. The
 * engine NEVER blocks on an unbounded wait: polling is iteration-bounded.
 */

import { canTransitionTask, type TaskStatus, type WorkerTask } from "./contracts";

export type ExecutorContext = {
  jobId: string;
  /** Attempt number (1-based) of this execution. */
  attempt: number;
};

export type ExecutorOutput = {
  /** R2 keys / workDir-relative paths produced (reused on retry). */
  outputRefs: string[];
  costUsd?: number;
  /** Set for async providers: parks the task until poll() says done. */
  providerTaskId?: string;
};

export type TaskExecutor = (task: EngineTask, ctx: ExecutorContext) => Promise<ExecutorOutput>;

/** Async poll: return done/failed/in-progress for a parked task. */
export type TaskPoller = (
  task: EngineTask,
) => Promise<{ done: boolean; failed: boolean; error?: string; outputRefs?: string[]; costUsd?: number }>;

export type EngineTask = Omit<WorkerTask, "id" | "createdAt" | "updatedAt"> & {
  /** Stable task id — the idempotency anchor for the whole production. */
  id: string;
  maxAttempts: number;
  /** Optional tasks do not block dependents when they cannot proceed. */
  optional?: boolean;
  /** True when the assigned provider is priced "paid" (budget hard-stop). */
  paid?: boolean;
  /** Dependency list (task ids). */
  dependsOn: string[];
  /** Task-specific inputs the executor consumes (text, outPath, prompt…). */
  params?: Record<string, unknown>;
  /** Provider-side task id while in waiting_for_provider (async providers). */
  providerTaskId?: string | null;
  createdAt?: string;
  updatedAt?: string;
};

export type WorkflowOptions = {
  budgetUsd?: number | null;
  isRetryable?: (error: unknown) => boolean;
  now?: () => number;
  /** Cap on async poll iterations per run (prevents unbounded blocking). */
  maxPollIterations?: number;
};

export type WorkflowSnapshot = {
  version: 1;
  jobId: string;
  budgetUsd: number | null;
  spentUsd: number;
  cancelled: boolean;
  tasks: Array<EngineTask & { createdAt: string; updatedAt: string }>;
};

export type WorkflowResult = {
  completed: boolean;
  cancelled: boolean;
  budgetExceeded: boolean;
  /** Tasks that could not proceed (failed / unavailable) — with reasons. */
  blocked: Array<{ id: string; reason: string }>;
  tasks: Array<EngineTask & { createdAt: string; updatedAt: string }>;
  totalCostUsd: number;
  /** Union of completed tasks' output references, in plan order. */
  outputRefs: string[];
};

const DEFAULT_RETRYABLE = (error: unknown): boolean =>
  Boolean(error && typeof error === "object" && (error as { retryable?: unknown }).retryable === true);

export class WorkflowEngine {
  private tasks: Map<string, EngineTask & { createdAt: string; updatedAt: string }>;
  private order: string[];
  private jobId: string;
  private budgetUsd: number | null;
  private spentUsd = 0;
  private cancelled = false;
  private budgetExceeded = false;
  private readonly isRetryable: (error: unknown) => boolean;
  private readonly now: () => number;
  private readonly maxPollIterations: number;

  constructor(tasks: EngineTask[], jobId: string, options: WorkflowOptions = {}) {
    this.jobId = jobId;
    this.budgetUsd = options.budgetUsd ?? null;
    this.isRetryable = options.isRetryable ?? DEFAULT_RETRYABLE;
    this.now = options.now ?? (() => Date.now());
    this.maxPollIterations = options.maxPollIterations ?? 1;
    this.tasks = new Map();
    this.order = [];
    for (const task of tasks) {
      const stamped = { ...task, createdAt: task.createdAt ?? new Date(this.now()).toISOString(), updatedAt: task.updatedAt ?? new Date(this.now()).toISOString() };
      if (this.tasks.has(stamped.id)) throw new Error(`Duplicate task id: ${stamped.id}`);
      this.tasks.set(stamped.id, stamped);
      this.order.push(stamped.id);
    }
    for (const task of tasks) {
      for (const dep of task.dependsOn) {
        if (!this.tasks.has(dep)) throw new Error(`Task ${task.id} depends on unknown task ${dep}`);
      }
    }
  }

  /** Serialize the full plan state (persist this as the production checkpoint). */
  snapshot(): WorkflowSnapshot {
    return {
      version: 1,
      jobId: this.jobId,
      budgetUsd: this.budgetUsd,
      spentUsd: this.spentUsd,
      cancelled: this.cancelled,
      tasks: this.order.map((id) => this.tasks.get(id) as EngineTask & { createdAt: string; updatedAt: string }),
    };
  }

  static restore(snapshot: WorkflowSnapshot, options?: WorkflowOptions): WorkflowEngine {
    const engine = new WorkflowEngine(snapshot.tasks, snapshot.jobId, options);
    engine.spentUsd = snapshot.spentUsd;
    engine.cancelled = snapshot.cancelled;
    // The checkpoint is authoritative for the budget; options win only when
    // the snapshot predates budget tracking (version < 1 is impossible, but
    // a null in the snapshot means "no cap was set").
    if (snapshot.budgetUsd !== null) engine.budgetUsd = snapshot.budgetUsd;
    // Task states come from the snapshot (the constructor copied them; the
    // snapshot IS the task list, so states are already in place).
    return engine;
  }

  cancel(): void {
    this.cancelled = true;
  }

  /**
   * Execute the plan. Returns after every task is terminal OR no progress is
   * possible (all remaining tasks blocked). Async tasks without a poller are
   * left in waiting_for_provider (checkpoint and resume later).
   */
  async run(executor: TaskExecutor, poll?: TaskPoller): Promise<WorkflowResult> {
    let progress = true;
    while (progress && !this.cancelled) {
      progress = false;

      // 1. Parked async tasks: advance them first.
      if (poll) {
        for (const id of this.order) {
          const task = this.get(id);
          if (task.status !== "waiting_for_provider" || !task.providerTaskId) continue;
          if (await this.pollTask(task, poll)) progress = true;
        }
      }

      // 2. Start every ready task.
      for (const id of this.order) {
        if (this.cancelled) break;
        const task = this.get(id);
        if (task.status !== "pending") continue;
        if (!this.dependenciesSatisfied(task)) continue;
        if (this.budgetBlocks(task)) {
          // Hard stop on PAID work once the budget is reached; free work may
          // continue (no silent overspend, no silent free→paid switch).
          this.transition(task, "cancelled", { error: "budget_exceeded" });
          this.budgetExceeded = true;
          // A cancelled task can never complete → its transitive dependents
          // can never run either. Cancel them too (otherwise the workflow
          // would end with tasks stuck pending forever).
          this.cascadeCancel(task.id, "budget_exceeded");
          continue;
        }
        progress = true;
        await this.executeTask(task, executor);
      }
    }

    return this.result();
  }

  /* ---------------------------------------------------------------- */

  private get(id: string): EngineTask & { createdAt: string; updatedAt: string } {
    const task = this.tasks.get(id);
    if (!task) throw new Error(`Unknown task: ${id}`);
    return task;
  }

  private transition(task: EngineTask, to: TaskStatus, meta: Partial<EngineTask> = {}): void {
    if (task.status === to) return;
    if (!canTransitionTask(task.status, to)) {
      throw new Error(`Illegal task transition ${task.id}: ${task.status} → ${to}`);
    }
    task.status = to;
    Object.assign(task, meta);
    task.updatedAt = new Date(this.now()).toISOString();
  }

  private dependenciesSatisfied(task: EngineTask): boolean {
    return task.dependsOn.every((depId) => {
      const dep = this.get(depId);
      if (dep.status === "completed") return true;
      // An optional dependency that cannot proceed must not block the rest.
      if (dep.optional && (dep.status === "failed" || dep.status === "cancelled")) return true;
      return false;
    });
  }

  /**
   * Cancel every transitive dependent of `rootId` that has not started or
   * finished yet. Used after a budget hard-stop so the plan reaches a
   * consistent resting state instead of dangling tasks.
   */
  private cascadeCancel(rootId: string, reason: string): void {
    const dependents = new Map<string, string[]>();
    for (const id of this.order) {
      for (const dep of this.get(id).dependsOn) {
        const list = dependents.get(dep) ?? [];
        list.push(id);
        dependents.set(dep, list);
      }
    }
    const queue = [rootId];
    const visited = new Set([rootId]);
    while (queue.length) {
      const current = queue.shift() as string;
      for (const child of dependents.get(current) ?? []) {
        if (visited.has(child)) continue;
        visited.add(child);
        const task = this.get(child);
        if (task.status === "pending" || task.status === "assigned" || task.status === "retrying" || task.status === "waiting_for_provider") {
          this.transition(task, "cancelled", { error: `${reason}_cascade` });
        }
        queue.push(child);
      }
    }
  }

  private budgetBlocks(task: EngineTask): boolean {
    if (this.budgetUsd === null) return false;
    // Once the budget is spent, stop scheduling PAID tasks. Free work (paid
    // === false) may continue. Without per-use pricing we gate on the
    // provider's declared pricing, never on a guessed cost.
    return this.spentUsd >= this.budgetUsd && task.paid === true;
  }

  private async executeTask(task: EngineTask & { createdAt: string; updatedAt: string }, executor: TaskExecutor): Promise<void> {
    this.transition(task, "assigned");
    this.transition(task, "running");
    task.attempts += 1;
    try {
      const output = await executor(task, { jobId: this.jobId, attempt: task.attempts });
      if (output.providerTaskId) {
        // Async provider: park from running (validating is for finished work).
        this.transition(task, "waiting_for_provider", { providerTaskId: output.providerTaskId, outputRefs: output.outputRefs ?? task.outputRefs });
        return; // resumed via poll (this run or a restored one)
      }
      this.transition(task, "validating");
      if (output.costUsd) this.spentUsd += output.costUsd;
      task.actualCostUsd = (task.actualCostUsd ?? 0) + (output.costUsd ?? 0);
      this.transition(task, "completed", { outputRefs: output.outputRefs, error: null });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      task.error = message.slice(0, 500);
      if (task.attempts < task.maxAttempts && this.isRetryable(error)) {
        this.transition(task, "retrying");
        this.transition(task, "pending"); // same id, same output slot — idempotent retry
      } else {
        this.transition(task, "failed");
      }
    }
  }

  /** Returns true when the task changed state (the run loop may continue). */
  private async pollTask(task: EngineTask & { createdAt: string; updatedAt: string }, poll: TaskPoller): Promise<boolean> {
    for (let iteration = 0; iteration < this.maxPollIterations; iteration += 1) {
      const status: { done: boolean; failed: boolean; error?: string; outputRefs?: string[]; costUsd?: number } =
        await poll(task).catch((error) => ({
          done: false,
          failed: true,
          error: (error as Error).message,
          outputRefs: undefined,
          costUsd: undefined,
        }));
      if (status.failed) {
        task.error = (status.error ?? "provider task failed").slice(0, 500);
        this.transition(task, "failed");
        if (task.attempts < task.maxAttempts) {
          this.transition(task, "retrying");
          this.transition(task, "pending"); // resubmit the provider job
        }
        return true;
      }
      if (status.done) {
        this.transition(task, "running", { providerTaskId: null });
        this.transition(task, "validating");
        if (status.costUsd) this.spentUsd += status.costUsd;
        this.transition(task, "completed", { outputRefs: status.outputRefs ?? task.outputRefs, error: null });
        return true;
      }
      // Not done: poll again until the iteration cap (bounded — never an
      // unbounded wait on a long-running provider job).
    }
    // Iteration cap reached: remain parked (the caller checkpoints and resumes).
    return false;
  }

  private result(): WorkflowResult {
    const tasks = this.order.map((id) => this.get(id));
    const blocked = tasks
      .filter((task) => task.status === "failed" || (task.status === "cancelled" && task.error !== null))
      .map((task) => ({ id: task.id, reason: task.error ?? "cancelled" }));
    const nonOptionalFailed = tasks.filter((task) => task.status === "failed" && !task.optional);
    // Completed = every task reached a resting state AND no non-optional task
    // failed. (waiting_for_provider means "resume later", not "done".)
    const resting = (task: EngineTask) =>
      task.status === "completed" || task.status === "failed" || task.status === "cancelled";
    const completed = !this.cancelled
      && tasks.length > 0
      && tasks.every(resting)
      && nonOptionalFailed.length === 0;
    return {
      completed,
      cancelled: this.cancelled,
      budgetExceeded: this.budgetExceeded,
      blocked,
      tasks,
      totalCostUsd: this.spentUsd,
      outputRefs: tasks.filter((t) => t.status === "completed").flatMap((t) => t.outputRefs),
    };
  }
}
