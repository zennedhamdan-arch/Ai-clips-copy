/**
 * ClipForge AI — specialist worker contracts + production task model.
 *
 * These are the INPUT/OUTPUT contracts for the "AI production company":
 * an AI Director (Phase 2) assigns each stage of a production to a
 * specialist worker, picks its provider/model through the capability
 * registry (selectWorkerProvider below), executes, validates, and records
 * the result as a WorkerTask.
 *
 * This file is pure contracts + a pure state machine. It contains NO
 * provider calls: the worker implementations that satisfy these interfaces
 * are built in later phases ON TOP of the existing routers (analysis /
 * audio) and the new image/video adapters — nothing here is a fake worker.
 */

import { evaluateModelAvailability, modelRegistry, type ModelRegistry, type RejectedModel, type RegisteredModel, type SelectionOptions } from "./registry";
import type { Capability } from "./capabilities";

/* ------------------------------------------------------------------ */
/* Worker roles + capability requirements                              */
/* ------------------------------------------------------------------ */

export const WORKER_ROLES = [
  "director",
  "research",
  "fact_check",
  "scriptwriter",
  "visual_director",
  "image_generation",
  "video_generation",
  "voice",
  "music",
  "quality_control",
  "editor",
  /** Non-AI mechanical steps (source restore, FFmpeg assembly, storage). */
  "engine",
] as const;

export type WorkerRole = (typeof WORKER_ROLES)[number];

export type WorkerCapabilityRequirement = {
  /** The model must support ALL of these. */
  allOf: Capability[];
  /** AND at least one of these (when present). E.g. video generation may be
   *  image-to-video OR text-to-video. */
  anyOf?: Capability[];
};

/**
 * What each specialist needs from a model. Kept strict on purpose: the
 * Director can only assign a worker a model the registry proves capable.
 */
export const WORKER_CAPABILITIES: Record<WorkerRole, WorkerCapabilityRequirement> = {
  director: { allOf: ["structured_output"] },
  research: { allOf: ["research", "structured_output"] },
  fact_check: { allOf: ["research", "structured_output"] },
  scriptwriter: { allOf: ["text_generation", "structured_output"] },
  visual_director: { allOf: ["structured_output"] },
  image_generation: { allOf: ["image_generation"] },
  video_generation: { allOf: [], anyOf: ["image_to_video", "text_to_video"] },
  voice: { allOf: ["text_to_speech"] },
  music: { allOf: ["music_selection"] },
  quality_control: { allOf: ["structured_output"] },
  editor: { allOf: ["structured_output"] },
  // Engine tasks carry their own capability requirement (e.g.
  // speech_to_text for transcription); a bare engine step needs no model.
  engine: { allOf: [] },
};

/* ------------------------------------------------------------------ */
/* Input / output contracts per specialist                             */
/* ------------------------------------------------------------------ */

export type ResearchInput = {
  jobId: string;
  topic: string;
  language?: string;
  /** Optional prior outline to research against. */
  outline?: string | null;
};

/** Research notes. `confidence` keeps verified facts separate from guesses. */
export type ResearchNotes = {
  jobId: string;
  summary: string;
  keyFacts: Array<{
    statement: string;
    confidence: "verified" | "likely" | "unverified";
    /** Source names/URLs — never fabricated. */
    sources: string[];
  }>;
  openQuestions: string[];
};

export type FactCheckInput = {
  jobId: string;
  claims: Array<{ id: string; statement: string; source?: string | null }>;
};

export type FactCheckReport = {
  jobId: string;
  verdicts: Array<{
    claimId: string;
    status: "verified" | "unsupported" | "conflicting" | "needs_human_review";
    evidence: string[];
    note?: string | null;
  }>;
};

export type ScriptInput = {
  jobId: string;
  mode: "movie_explainer" | "documentary";
  /** Documentary topic; movie mode derives from the source story. */
  topic?: string;
  storySummary: string;
  targetSec: number;
  tone?: string;
  language?: string;
};

/** Original commentary — never reproduced source dialogue. */
export type ScriptOutput = {
  jobId: string;
  title: string;
  sections: Array<{
    heading: string;
    narration: string;
    startSec: number | null;
    visualPrompt?: string | null;
  }>;
};

export type VisualPlanInput = {
  jobId: string;
  script: ScriptOutput;
  /** Movie mode: real footage exists; documentary: no source footage. */
  sourceFootageAvailable: boolean;
};

export type VisualPlan = {
  jobId: string;
  scenes: Array<{
    index: number;
    heading: string;
    mediaKind: "source_footage" | "image" | "generated_video";
    imagePrompt: string | null;
    /** Continuity notes (palette, style, camera) for consistency. */
    continuity: string | null;
  }>;
};

export type ImageRequest = {
  jobId: string;
  sceneIndex: number;
  prompt: string;
  width: number;
  height: number;
  styleRef?: string | null;
  /** Retries of the same request must reuse the same output object key. */
  idempotencyKey: string;
};

export type ImageResult = {
  jobId: string;
  sceneIndex: number;
  /** Verified R2 object key of the generated image. */
  objectKey: string;
  width: number;
  height: number;
  provider: string;
  model: string;
  bytes: number;
  durationMs: number;
};

export type VideoGenRequest = {
  jobId: string;
  sceneIndex: number;
  mode: "text_to_video" | "image_to_video";
  prompt: string;
  firstFrameKey?: string | null;
  targetSec: number;
  idempotencyKey: string;
};

/** Async provider lifecycle — the app must NEVER block an HTTP request on this. */
export type VideoGenTaskStatus = "queued" | "generating" | "completed" | "failed" | "expired";

export type VideoGenTask = {
  jobId: string;
  sceneIndex: number;
  /** Provider-side task id (poll this; the submission returns immediately). */
  providerTaskId: string;
  provider: string;
  model: string;
  status: VideoGenTaskStatus;
  objectKey: string | null;
  error: string | null;
};

export type VoiceRequest = {
  jobId: string;
  text: string;
  outPath: string;
  voice?: string | null;
};

export type VoiceResult = {
  providerId: string;
  filePath: string;
  bytes: number;
  durationSec: number;
};

export type MusicRequest = {
  jobId: string;
  topic?: string;
  mood?: string;
  energy?: "low" | "medium" | "high";
  durationSec: number;
  outPath: string;
};

export type MusicResult = {
  providerId: string;
  filePath: string;
  title: string;
  artist: string | null;
  durationSec: number;
  /** Ducking volume applied under narration (0..1). */
  volume: number;
};

export type QualityCheckInput = {
  jobId: string;
  assets: Array<{
    kind: "image" | "video" | "audio";
    objectKey: string;
    sceneIndex: number | null;
  }>;
};

export type QualityCheckReport = {
  jobId: string;
  passed: boolean;
  issues: Array<{
    assetIndex: number | null;
    severity: "blocker" | "warning";
    code: string;
    detail: string;
  }>;
};

export type EditPlanInput = {
  jobId: string;
  scenes: Array<{
    index: number;
    mediaKey: string;
    mediaKind: "source_footage" | "image" | "generated_video";
    narrationKey: string;
    narrationSec: number;
    targetSec: number;
    captions?: string | null;
  }>;
};

/** Consumed by the EXISTING FFmpeg engine — the Editor plans, FFmpeg renders. */
export type EditPlan = {
  jobId: string;
  bodyDurationSec: number;
  musicKey: string | null;
  musicVolume: number | null;
  steps: Array<{
    op: "cut" | "concat" | "mix_audio" | "burn_captions";
    refs: string[];
    params: Record<string, unknown>;
  }>;
};

/* ------------------------------------------------------------------ */
/* Worker interface                                                    */
/* ------------------------------------------------------------------ */

/**
 * A specialist worker. Implementations (Phases 2–4) wrap the existing
 * routers / adapters; `validate` must reject bad outputs so the Director
 * can request corrections instead of shipping them.
 */
export interface AiWorker<I, O> {
  readonly role: WorkerRole;
  execute(input: I): Promise<O>;
  validate(output: O): void;
}

/* ------------------------------------------------------------------ */
/* Capability-aware worker → provider assignment                       */
/* ------------------------------------------------------------------ */

export type WorkerSelection = {
  role: WorkerRole;
  /** Models that satisfy the role's capability requirement, priority order. */
  eligible: RegisteredModel[];
  /** Every other registered model, with the exact reason it was not eligible. */
  rejected: RejectedModel[];
};

function satisfiesRequirement(model: RegisteredModel, requirement: WorkerCapabilityRequirement): boolean {
  const caps = new Set(model.capabilities);
  for (const capability of requirement.allOf) {
    if (!caps.has(capability)) return false;
  }
  if (requirement.anyOf && !requirement.anyOf.some((capability) => caps.has(capability))) return false;
  return true;
}

/**
 * Assign the best configured provider/model to a specialist worker.
 * Pure: same inputs, same outputs — safe for the Director's planning pass
 * and for tests. Returns empty `eligible` (with reasons) when no provider
 * can do the job, so the Director can report "cannot proceed" instead of
 * silently picking an incompatible model.
 */
export function selectWorkerProvider(
  role: WorkerRole,
  registry: ModelRegistry = modelRegistry,
  options?: SelectionOptions,
): WorkerSelection {
  const requirement = WORKER_CAPABILITIES[role];
  const eligible: RegisteredModel[] = [];
  const rejected: RejectedModel[] = [];

  for (const model of registry.models) {
    if (!satisfiesRequirement(model, requirement)) {
      rejected.push({
        model,
        reason: "incompatible_capability",
        detail: `${model.provider}/${model.model} cannot serve ${role} (needs all of [${requirement.allOf.join(", ") || "—"}]${requirement.anyOf ? ` and one of [${requirement.anyOf.join(", ")}]` : ""})`,
      });
      continue;
    }
    // Same configured / credentials / paid-gating checks as capability
    // selection — a worker can never be handed an unconfigured or (without
    // explicit opt-in) paid model.
    const unavailable = evaluateModelAvailability(model, options ?? {});
    if (unavailable) {
      rejected.push(unavailable);
      continue;
    }
    eligible.push(model);
  }
  return { role, eligible, rejected };
}

/* ------------------------------------------------------------------ */
/* Production task model (workflow engine state, Phase 2)              */
/* ------------------------------------------------------------------ */

export const TASK_STATUSES = [
  "pending",
  "assigned",
  "running",
  "validating",
  "completed",
  "failed",
  "retrying",
  "cancelled",
  "waiting_for_provider",
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const TERMINAL_TASK_STATUSES: readonly TaskStatus[] = ["completed", "cancelled"];

/** One unit of production work, owned by one worker, resumable + idempotent. */
export type WorkerTask = {
  id: string;
  jobId: string;
  workerRole: WorkerRole;
  provider: string | null;
  model: string | null;
  /** R2 keys / workDir-relative paths this task reads. */
  inputRefs: string[];
  /** R2 keys / workDir-relative paths this task produced. */
  outputRefs: string[];
  status: TaskStatus;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  error: string | null;
  estimatedCostUsd: number | null;
  actualCostUsd: number | null;
  /** Same (jobId, role, stage, input digest) retry must reuse this key so a
   *  retried task never creates duplicate assets or duplicate provider work. */
  idempotencyKey: string;
};

/** Legal task-state transitions (everything else is a programming bug). */
const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["assigned", "cancelled"],
  assigned: ["running", "waiting_for_provider", "cancelled"],
  // An attempt can fail while running (→ retrying when retryable, → failed
  // when not) or hand off to an async provider (→ waiting_for_provider).
  running: ["validating", "failed", "retrying", "waiting_for_provider", "cancelled"],
  waiting_for_provider: ["running", "failed", "cancelled"],
  validating: ["completed", "failed", "retrying"],
  retrying: ["pending", "assigned", "cancelled"],
  failed: ["retrying", "cancelled"],
  completed: [],
  cancelled: [],
};

export function canTransitionTask(from: TaskStatus, to: TaskStatus): boolean {
  return TASK_TRANSITIONS[from]?.includes(to) ?? false;
}

export function isTerminalTask(status: TaskStatus): boolean {
  return TERMINAL_TASK_STATUSES.includes(status);
}
