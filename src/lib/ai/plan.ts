/**
 * ClipForge AI — production plan builder.
 *
 * The Director's understanding of a production: each mode maps to a task
 * graph of specialist workers with real dependencies, mirroring the actual
 * pipeline stages (so progress shown to the user is REAL workflow state,
 * not a fake percentage).
 *
 * These plans describe WORK, not providers: provider/model resolution
 * happens in the Director through the capability registry, which keeps this
 * module pure and mode-logic focused.
 */

import type { Capability } from "./capabilities";
import type { WorkerRole } from "./contracts";
import type { EngineTask } from "./workflow";
import type { JobMode } from "../types";

export type PlannedTask = {
  id: string;
  title: string;
  workerRole: WorkerRole | "engine";
  /** Capability requirement used for provider resolution (engine tasks: none). */
  capabilities: Capability[];
  dependsOn: string[];
  /** Optional tasks (e.g. image generation) don't block the production
   *  when no provider can serve them — the pipeline falls back. */
  optional: boolean;
  /** Local work (FFmpeg assembly) — never assigned an external provider. */
  local: boolean;
  /** Existing pipeline stage this task reports progress under. */
  stage: string;
};

export function taskDefaults(workerRole: WorkerRole | "engine"): Pick<EngineTask, "workerRole" | "attempts" | "maxAttempts" | "provider" | "model" | "estimatedCostUsd" | "actualCostUsd"> {
  return {
    workerRole,
    provider: null,
    model: null,
    attempts: 0,
    maxAttempts: 2,
    estimatedCostUsd: null,
    actualCostUsd: null,
  };
}

const TASK_ID_PREFIX = (jobId: string, id: string) => `task_${jobId}_${id}`;

export function planTaskId(jobId: string, id: string): string {
  return TASK_ID_PREFIX(jobId, id);
}

/**
 * The three production plans. Task ids are stable slugs — they double as the
 * idempotency anchors (re-running a job reuses the same task ids, so retries
 * never duplicate assets or provider work).
 */
export function buildProductionPlan(jobId: string, mode: JobMode): PlannedTask[] {
  const tasks = MODE_PLANS[mode].map((task) => ({ ...task, id: TASK_ID_PREFIX(jobId, task.id) }));
  return tasks;
}

type RawTask = Omit<PlannedTask, "id"> & { id: string };

const MODE_PLANS: Record<JobMode, RawTask[]> = {
  /* Video → Shorts ---------------------------------------------------- */
  clips: [
    { id: "transcribe", title: "Transcribe source audio", workerRole: "engine", capabilities: ["speech_to_text"], dependsOn: [], optional: false, local: false, stage: "transcribing" },
    { id: "discover", title: "Discover promising moments", workerRole: "research", capabilities: ["research", "structured_output"], dependsOn: ["transcribe"], optional: false, local: false, stage: "analyzing" },
    { id: "select", title: "Select + validate clips", workerRole: "quality_control", capabilities: ["structured_output"], dependsOn: ["discover"], optional: false, local: false, stage: "selecting" },
    { id: "render", title: "Render vertical clips + captions", workerRole: "editor", capabilities: [], dependsOn: ["select"], optional: false, local: true, stage: "rendering" },
    { id: "finalize", title: "Verify + store deliverables", workerRole: "quality_control", capabilities: [], dependsOn: ["render"], optional: false, local: true, stage: "finalizing" },
  ],
  /* Movie Explainer ---------------------------------------------------- */
  movie_explainer: [
    { id: "transcribe", title: "Transcribe source audio", workerRole: "engine", capabilities: ["speech_to_text"], dependsOn: [], optional: false, local: false, stage: "transcribing" },
    { id: "story", title: "Understand story + characters", workerRole: "research", capabilities: ["research", "structured_output"], dependsOn: ["transcribe"], optional: false, local: false, stage: "story_analysis" },
    { id: "script", title: "Write original narration script", workerRole: "scriptwriter", capabilities: ["text_generation", "structured_output"], dependsOn: ["story"], optional: false, local: false, stage: "writing" },
    { id: "scenes", title: "Select scenes for each section", workerRole: "visual_director", capabilities: ["structured_output"], dependsOn: ["script"], optional: false, local: false, stage: "scene_select" },
    { id: "narration", title: "Generate narration (TTS)", workerRole: "voice", capabilities: ["text_to_speech"], dependsOn: ["scenes"], optional: false, local: false, stage: "narration" },
    { id: "music", title: "Select background music", workerRole: "music", capabilities: ["music_selection"], dependsOn: ["scenes"], optional: true, local: false, stage: "rendering" },
    { id: "render", title: "Compose final explainer (FFmpeg)", workerRole: "editor", capabilities: [], dependsOn: ["narration", "music"], optional: false, local: true, stage: "rendering" },
    { id: "finalize", title: "Verify + store final video", workerRole: "quality_control", capabilities: [], dependsOn: ["render"], optional: false, local: true, stage: "finalizing" },
  ],
  /* Documentary -------------------------------------------------------- */
  documentary: [
    { id: "research", title: "Research the subject", workerRole: "research", capabilities: ["research", "structured_output"], dependsOn: [], optional: false, local: false, stage: "researching" },
    { id: "factcheck", title: "Fact-check key claims", workerRole: "fact_check", capabilities: ["research", "structured_output"], dependsOn: ["research"], optional: true, local: false, stage: "outlining" },
    { id: "script", title: "Write original documentary script", workerRole: "scriptwriter", capabilities: ["text_generation", "structured_output"], dependsOn: ["research"], optional: false, local: false, stage: "writing" },
    { id: "scene_plan", title: "Plan scenes + visual prompts", workerRole: "visual_director", capabilities: ["structured_output"], dependsOn: ["script"], optional: false, local: false, stage: "scene_plan" },
    { id: "images", title: "Generate scene images", workerRole: "image_generation", capabilities: ["image_generation"], dependsOn: ["scene_plan"], optional: true, local: false, stage: "assets" },
    { id: "narration", title: "Generate narration (TTS)", workerRole: "voice", capabilities: ["text_to_speech"], dependsOn: ["scene_plan"], optional: false, local: false, stage: "narration" },
    { id: "music", title: "Select background music", workerRole: "music", capabilities: ["music_selection"], dependsOn: ["scene_plan"], optional: true, local: false, stage: "rendering" },
    { id: "render", title: "Compose final documentary (FFmpeg)", workerRole: "editor", capabilities: [], dependsOn: ["images", "narration", "music"], optional: false, local: true, stage: "rendering" },
    { id: "finalize", title: "Verify + store final video", workerRole: "quality_control", capabilities: [], dependsOn: ["render"], optional: false, local: true, stage: "finalizing" },
  ],
};

/** The raw (job-agnostic) plan for a mode — used by tests + the Director. */
export function modePlan(mode: JobMode): RawTask[] {
  return MODE_PLANS[mode];
}
