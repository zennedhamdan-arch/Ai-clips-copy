/**
 * ClipForge AI — the AI Director.
 *
 * The Director UNDERSTANDS the production request (mode), BREAKS IT INTO
 * DEPENDENT TASKS (./plan.ts), SELECTS SPECIALIST WORKERS + PROVIDERS by
 * CAPABILITY (./registry.ts — never by hardcoded name), and COORDINATES
 * execution through the workflow engine (./workflow.ts) with bounded
 * retries, checkpoints and budget control.
 *
 * It does NOT call every model sequentially: tasks run when their
 * dependencies complete, optional capabilities that cannot proceed (e.g.
 * image generation with no provider) are reported and skipped with a
 * documented fallback instead of failing the production, and a paid model
 * is only ever assigned when paid usage is explicitly enabled.
 */

import { config } from "../config";
import type { JobMode } from "../types";
import { buildProductionPlan, planTaskId, type PlannedTask } from "./plan";
import { modelRegistry, selectForRequirement, type ModelRegistry, type RejectedModel } from "./registry";
import { WorkflowEngine, type EngineTask, type TaskExecutor, type TaskPoller, type WorkflowResult } from "./workflow";
import type { WorkerRole } from "./contracts";

export type DirectorOptions = {
  registry?: ModelRegistry;
  paidGenerationEnabled?: boolean;
  /** Hard budget for paid work (USD). null/undefined = no cap. */
  budgetUsd?: number | null;
  /** Env snapshot for credential checks (defaults to process.env). Tests
   *  inject a deterministic env here. */
  env?: Record<string, string | undefined>;
};

export type TaskAssignment = {
  taskId: string;
  slug: string;
  title: string;
  workerRole: WorkerRole;
  stage: string;
  optional: boolean;
  local: boolean;
  provider: string | null;
  model: string | null;
  /** True when the assigned provider is priced "paid". */
  paid: boolean;
  /** Why no provider could be assigned (null when assigned or local). */
  unavailableReason: string | null;
};

export type ProductionReport = {
  jobId: string;
  mode: JobMode;
  assignments: TaskAssignment[];
  /** Engine-ready tasks (provider/model/paid pre-assigned, deps wired). */
  engineTasks: EngineTask[];
  /** Honest cost visibility: we do not claim prices we have not verified. */
  estimatedCostUsd: number | null;
  /** Tasks that cannot proceed (optional tasks fall back; this is reported). */
  unavailable: Array<{ taskId: string; slug: string; reason: string }>;
};

export type DirectorJob = { id: string; mode: JobMode };

export type Director = {
  /** Plan + capability-aware provider resolution. Pure & synchronous. */
  planProduction(job: DirectorJob): ProductionReport;
  /**
   * Coordinate a production: run the plan through the workflow engine.
   * `executors` maps task slugs (e.g. "narration") to worker executors; an
   * unregistered slug fails its task with a clear error (never a silent
   * no-op). Optional tasks that fail do not block the rest of the plan.
   */
  runProduction(
    job: DirectorJob,
    executors: Partial<Record<string, TaskExecutor>>,
    options?: { poll?: TaskPoller; isRetryable?: (error: unknown) => boolean; taskParams?: Record<string, Record<string, unknown>>; budgetUsd?: number | null },
  ): Promise<{ report: ProductionReport; result: WorkflowResult }>;
};

function unavailableReason(rejected: RejectedModel[]): string {
  if (!rejected.length) return "no_provider_registered";
  const reasons = new Set(rejected.map((r) => r.reason));
  if (reasons.has("paid_disabled")) return "paid_generation_disabled";
  if (reasons.has("missing_credentials")) return "missing_credentials";
  if (reasons.has("not_in_provider_order")) return "provider_order";
  return "no_provider_registered";
}

export function createDirector(options: DirectorOptions = {}): Director {
  const registry = options.registry ?? modelRegistry;
  const paidEnabled = options.paidGenerationEnabled ?? config.paidGenerationEnabled;
  const defaultBudgetUsd = options.budgetUsd ?? null;
  const env = options.env;

  const planProduction = (job: DirectorJob): ProductionReport => {
    const plan = buildProductionPlan(job.id, job.mode);
    const assignments: TaskAssignment[] = [];
    const engineTasks: EngineTask[] = [];
    const unavailable: ProductionReport["unavailable"] = [];

    for (const task of plan) {
      // PlannedTask.id is the full task id (task_${jobId}_${slug}); the slug
      // is the suffix the executors are keyed by.
      const slug = task.id.slice(`task_${job.id}_`.length);
      const taskId = task.id;

      // Local mechanical work (FFmpeg assembly / storage) never gets a
      // provider — it is the rendering engine, not an AI call.
      if (task.local || task.capabilities.length === 0) {
        assignments.push({
          taskId, slug, title: task.title, workerRole: task.workerRole, stage: task.stage,
          optional: task.optional, local: task.local,
          provider: null, model: null, paid: false, unavailableReason: null,
        });
        engineTasks.push({
          id: taskId, jobId: job.id, workerRole: task.workerRole, provider: null, model: null,
          inputRefs: [], outputRefs: [], status: "pending", attempts: 0,
          error: null, estimatedCostUsd: null, actualCostUsd: null,
          idempotencyKey: `${job.id}:${slug}`,
          maxAttempts: 2, optional: task.optional,
          dependsOn: task.dependsOn.map((d) => planTaskId(job.id, d)),
        });
        continue;
      }

      const { eligible, rejected } = selectForRequirement(registry, { allOf: task.capabilities }, {
        paidGenerationEnabled: paidEnabled,
        env,
      });
      const chosen = eligible[0] ?? null;
      const reason = chosen ? null : unavailableReason(rejected);
      assignments.push({
        taskId, slug, title: task.title, workerRole: task.workerRole, stage: task.stage,
        optional: task.optional, local: task.local,
        provider: chosen?.provider ?? null,
        model: chosen?.model ?? null,
        paid: chosen?.pricing === "paid",
        unavailableReason: reason,
      });
      engineTasks.push({
        id: taskId, jobId: job.id, workerRole: task.workerRole,
        provider: chosen?.provider ?? null,
        model: chosen?.model ?? null,
        inputRefs: [], outputRefs: [], status: "pending", attempts: 0,
        error: null, estimatedCostUsd: null, actualCostUsd: null,
        idempotencyKey: `${job.id}:${slug}`,
        maxAttempts: 2,
        optional: task.optional,
        paid: chosen?.pricing === "paid",
        dependsOn: task.dependsOn.map((d) => planTaskId(job.id, d)),
      });
      if (!chosen && reason) {
        unavailable.push({ taskId, slug, reason });
      }
    }

    return {
      jobId: job.id,
      mode: job.mode,
      assignments,
      engineTasks,
      estimatedCostUsd: null, // prices are not claimed without provider data
      unavailable,
    };
  };

  return {
    planProduction,

    async runProduction(job, executors, options) {
      const report = planProduction(job);
      const engine = new WorkflowEngine(report.engineTasks, job.id, {
        budgetUsd: options?.budgetUsd ?? defaultBudgetUsd,
        isRetryable: options?.isRetryable,
      });
      const executor: TaskExecutor = async (task, ctx) => {
        const slug = task.id.slice(`task_${job.id}_`.length);
        if (options?.taskParams?.[slug]) {
          task.params = { ...task.params, ...options.taskParams[slug] };
        }
        const exec = executors[slug];
        if (!exec) {
          throw new Error(`No executor registered for production task "${slug}"`);
        }
        return exec(task, ctx);
      };
      const result = await engine.run(executor, options?.poll);
      return { report, result };
    },
  };
}

/** The shared production Director (production registry, config-driven). */
export const director = createDirector();

// Re-export for callers that build plans directly.
export type { PlannedTask };
