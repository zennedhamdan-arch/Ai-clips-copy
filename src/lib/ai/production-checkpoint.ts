/**
 * ClipForge AI — production checkpoints for the dashboard (Phase 6).
 *
 * The pipelines keep their existing stages; this module DERIVES the real
 * workflow state (plan task → status) from the job row at every stage
 * change, and stores it via the taskstore (job_tasks rows + job_workflow
 * snapshot). The dashboard then shows REAL task-level progress, provider
 * and model per task, and real cost — no fake percentages, no secrets
 * (rows contain provider/model NAMES only, never credentials).
 *
 * Honest-state rules:
 *  - a task whose pipeline stage has passed → completed;
 *  - the current stage's tasks → running; future stages → pending;
 *  - optional tasks the pipeline never runs (documentary fact-check) →
 *    cancelled with a reason, never faked as completed;
 *  - documentary "images" is completed only when a scene visual actually
 *    came from a generated image/video; otherwise cancelled as
 *    "procedural_fallback";
 *  - music is completed only when the job has a music source;
 *  - failed job → the current stage's tasks are failed (with the job
 *    error), downstream stays pending.
 */

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { jobs } from "@/db/schema";
import { config } from "../config";
import type { JobMode } from "../types";
import type { DocumentaryScene } from "../types";
import { buildProductionPlan, planTaskId } from "./plan";
import { saveWorkflowCheckpoint } from "./taskstore";
import type { EngineTask, WorkflowSnapshot } from "./workflow";

export type ProductionFacts = {
  /** The job's current pipeline stage (its terminal "done" included). */
  stage: string;
  /** The job's status (drives failed/completed derivation). */
  status: string;
  /** Job error message when failed. */
  error: string | null;
  /** Documentary scene assetSources ("generated_video" | "generated" | "procedural"); null = non-doc/no scenes yet. */
  assetSources: string[] | null;
  /** True when the job has a music source (object key or filename). */
  hasMusic: boolean;
  /** True when the job has a transcript (clips/movie transcribe task). */
  hasTranscript: boolean;
};

/** Pipeline stage order per mode, mapped to the plan slugs each stage covers. */
const MODE_STAGE_SLUGS: Record<JobMode, Array<{ stage: string; slugs: string[] }>> = {
  clips: [
    { stage: "preparing_transcript", slugs: ["transcribe"] },
    { stage: "analyzing", slugs: ["discover"] },
    { stage: "ranking", slugs: ["discover"] },
    { stage: "selecting", slugs: ["select"] },
    { stage: "rendering", slugs: ["render"] },
    { stage: "finalizing", slugs: ["finalize"] },
  ],
  movie_explainer: [
    { stage: "story_analysis", slugs: ["story"] },
    { stage: "writing", slugs: ["script"] },
    { stage: "narration", slugs: ["narration"] },
    { stage: "rendering", slugs: ["scenes", "music", "render"] },
    { stage: "finalizing", slugs: ["finalize"] },
  ],
  documentary: [
    { stage: "researching", slugs: ["research"] },
    { stage: "outlining", slugs: ["research"] },
    { stage: "writing", slugs: ["script"] },
    { stage: "scene_plan", slugs: ["scene_plan"] },
    { stage: "assets", slugs: ["images"] },
    { stage: "narration", slugs: ["narration"] },
    { stage: "rendering", slugs: ["music", "render"] },
    { stage: "finalizing", slugs: ["finalize"] },
  ],
};

const TERMINAL_STAGES = new Set(["done"]);

function baseTask(jobId: string, slug: string, workerRole: EngineTask["workerRole"], dependsOn: string[], optional: boolean): EngineTask {
  return {
    id: planTaskId(jobId, slug),
    jobId,
    workerRole,
    provider: null,
    model: null,
    inputRefs: [],
    outputRefs: [],
    status: "pending",
    attempts: 0,
    error: null,
    estimatedCostUsd: null,
    actualCostUsd: null,
    idempotencyKey: `${jobId}:${slug}`,
    maxAttempts: 2,
    optional,
    dependsOn,
  };
}

/**
 * Pure: derive the real per-task workflow state for a job from its current
 * pipeline stage + facts. Deterministic — the same job row always yields
 * the same checkpoint.
 */
export function deriveProductionTasks(jobId: string, mode: JobMode, facts: ProductionFacts): EngineTask[] {
  const plan = buildProductionPlan(jobId, mode);
  const stageEntries = MODE_STAGE_SLUGS[mode] ?? [];
  const currentIndex = stageEntries.findIndex((entry) => entry.stage === facts.stage);
  const passedTerminal = TERMINAL_STAGES.has(facts.stage) || facts.status === "completed" || facts.status === "partial";
  const failedNow = facts.status === "failed" && currentIndex >= 0;

  const tasks: EngineTask[] = plan.map((planned) => {
    const slug = planned.id.slice(`task_${jobId}_`.length);
    const task = baseTask(jobId, slug, planned.workerRole === "engine" ? "engine" : planned.workerRole, [], planned.optional);
    const stageIndex = stageEntries.findIndex((entry) => entry.slugs.includes(slug));
    // Tasks with no stage mapping: the movie transcribe is a prerequisite
    // (done before story_analysis, no dedicated stage); everything else
    // (e.g. documentary fact-check) is never run by the pipelines — report
    // them honestly, not as completed.
    if (stageIndex === -1) {
      if (mode === "movie_explainer" && slug === "transcribe") {
        task.status = facts.hasTranscript ? "completed" : "pending";
      } else {
        task.status = "cancelled";
        task.error = "not_run_in_this_deployment";
      }
      return task;
    }
    if (passedTerminal) {
      task.status = "completed";
    } else if (failedNow) {
      task.status = stageIndex <= currentIndex ? (stageIndex < currentIndex ? "completed" : "failed") : "pending";
      if (stageIndex === currentIndex && facts.error) task.error = facts.error.slice(0, 500);
    } else if (currentIndex === -1) {
      task.status = "pending";
    } else if (stageIndex < currentIndex) {
      task.status = "completed";
    } else if (stageIndex === currentIndex) {
      task.status = "running";
    } else {
      task.status = "pending";
    }
    return task;
  });

  // Honest overrides for optional/derived tasks (after the stage mapping).
  const bySlug = new Map(tasks.map((t) => [t.id.slice(`task_${jobId}_`.length), t]));
  const factcheck = bySlug.get("factcheck");
  if (factcheck && factcheck.status === "completed") {
    factcheck.status = "cancelled";
    factcheck.error = "not_run_in_this_deployment";
  }
  if (mode === "documentary") {
    const images = bySlug.get("images");
    if (images && (passedTerminal || (currentIndex >= 0 && stageEntries.findIndex((e) => e.stage === "assets") < currentIndex))) {
      const anyGenerated = (facts.assetSources ?? []).some((s) => s === "generated" || s === "generated_video");
      if (!anyGenerated) {
        images.status = "cancelled";
        images.error = "procedural_fallback";
      } else {
        images.provider = "gemini";
        images.model = images.outputRefs.length ? config.geminiImageModel : config.geminiImageModel;
      }
    }
  }
  const music = bySlug.get("music");
  if (music && music.status === "completed" && !facts.hasMusic) {
    music.status = "cancelled";
    music.error = "no_music_selected";
  } else if (music && music.status === "running" && !facts.hasMusic) {
    music.status = "cancelled";
    music.error = "no_music_selected";
  }
  const transcribe = bySlug.get("transcribe");
  if (mode === "clips" && transcribe && facts.hasTranscript && transcribe.status === "completed") {
    transcribe.provider = "groq";
    transcribe.model = "whisper-large-v3";
  }
  return tasks;
}

/**
 * Persist the production checkpoint for a job (called from setStage — the
 * single stage funnel of all pipelines). Never throws into the pipeline:
 * a checkpoint write failure must not sink a production.
 */
export async function persistProductionCheckpoint(jobId: string): Promise<void> {
  const [job] = await db.select().from(jobs).where(eq(jobs.id, jobId)).limit(1);
  if (!job) return;
  const scenes = (job.scenes as DocumentaryScene[] | null) ?? null;
  const tasks = deriveProductionTasks(jobId, job.mode as JobMode, {
    stage: job.stage,
    status: job.status,
    error: (job.error as { message?: string } | null)?.message ?? null,
    assetSources: scenes ? scenes.map((s) => s.assetSource ?? "procedural") : null,
    hasMusic: Boolean(job.musicObjectKey || job.musicFileName),
    hasTranscript: Boolean(job.transcript || job.transcriptText),
  });
  const now = new Date().toISOString();
  const snapshot: WorkflowSnapshot = {
    version: 1,
    jobId,
    budgetUsd: config.jobMaxCostUsd,
    spentUsd: job.costUsd ?? 0,
    cancelled: false,
    tasks: tasks.map((t) => ({ ...t, createdAt: now, updatedAt: now })),
  };
  await saveWorkflowCheckpoint(snapshot);
}

/** Fire-and-forget wrapper used by setStage (never breaks the pipeline). */
export function scheduleProductionCheckpoint(jobId: string): void {
  void persistProductionCheckpoint(jobId).catch((error) => {
    console.warn(`[job ${jobId}] production checkpoint write failed: ${(error as Error).message}`);
  });
}
