/**
 * ClipForge AI — model capability registry.
 *
 * Central, capability-aware model selection. It does NOT replace the existing
 * provider routers (analyze.ts keeps the ANALYSIS_PROVIDERS order for text/
 * structured JSON; audio/router.ts keeps the TTS/music order). Those routers
 * remain the execution layer. The registry is the SELECTION layer: given a
 * capability (or a specialist worker role), it answers which configured
 * providers are eligible, in priority order, and WHY every other registered
 * provider was rejected.
 *
 * Hard rules:
 *  - a model is only eligible when it declares the requested capability
 *    (a text model can never be selected for image_generation);
 *  - a model is only eligible when every required env var is configured
 *    (missing credentials are reported, never guessed);
 *  - a model priced "paid" is only eligible when paid usage is explicitly
 *    enabled (PAID_GENERATION_ENABLED) — free-first, never silent;
 *  - order is priority: the registry table order (which mirrors the existing
 *    ANALYSIS_PROVIDERS / AUDIO_*_PROVIDERS orders) is never re-sorted.
 *
 * Pure and synchronous — safe to call from any layer, including tests without
 * network access.
 */

import { config } from "../config";
import type { Capability, ProviderPricing } from "./capabilities";

export type RegisteredModel = {
  /** Stable registry id (logs, task metadata). */
  id: string;
  /** Provider name shown to the user (never a secret). */
  provider: string;
  /** Model identifier (env-configurable where the app allows it). */
  model: string;
  /** What this provider/model can actually do. Declared, not assumed. */
  capabilities: Capability[];
  /** Env var names that must be non-empty for this entry to be usable. */
  requiresEnv: string[];
  /** Conservative pricing knowledge (see ProviderPricing). */
  pricing: ProviderPricing;
  /** Provider runs long jobs as async tasks (submit → poll → retrieve). */
  supportsAsyncTasks: boolean;
  /** Known output limit where relevant. */
  maxOutputTokens?: number;
  /** Per-request timeout in seconds where the app tunes one. */
  timeoutSec?: number;
  notes?: string;
};

export type RejectionReason =
  | "incompatible_capability"
  | "missing_credentials"
  | "paid_disabled"
  | "not_in_provider_order";

export type RejectedModel = {
  model: RegisteredModel;
  reason: RejectionReason;
  detail: string;
  /** Env var names that are missing (missing_credentials only). */
  missingEnv?: string[];
};

export type SelectionResult = {
  capability: Capability;
  /** Eligible models, in priority (registry) order. First = primary. */
  eligible: RegisteredModel[];
  /** Every registered model that was NOT eligible, with the reason why. */
  rejected: RejectedModel[];
};

export type SelectionOptions = {
  /** Env snapshot. Defaults to process.env (live read, test-injectable). */
  env?: Record<string, string | undefined>;
  /** Allow "paid" models. Default: config.paidGenerationEnabled (false). */
  paidGenerationEnabled?: boolean;
  /** When set, only models of these providers are considered (in table order). */
  onlyProviders?: readonly string[];
};

/* ------------------------------------------------------------------ */
/* The ClipForge registry table                                        */
/* ------------------------------------------------------------------ */

/**
 * The registry table for this deployment. Order = priority, mirroring the
 * existing routers:
 *   text/structured:  gemini → openrouter → groq → nvidia (ANALYSIS_PROVIDERS)
 *   speech-to-text:   groq whisper
 *   text-to-speech:   gemini → openai → fish  (AUDIO_TTS_PROVIDERS default)
 *   music selection:  b2 → freetouse          (AUDIO_MUSIC_PROVIDERS default)
 *
 * Only VERIFIED capabilities are declared. Image/video generation providers
 * are intentionally absent: no such provider is configured in this app yet,
 * and capabilities are never assumed from a provider's catalog. Phase 3/4
 * adapters register their entries here after their endpoint, auth, output
 * format and limits are verified.
 */
export function buildClipForgeRegistry(): RegisteredModel[] {
  return [
    // --- Text / structured-output (analysis router order) -------------
    {
      id: "gemini-text",
      provider: "gemini",
      model: config.geminiTextModel || "unconfigured",
      capabilities: ["text_generation", "reasoning", "research", "structured_output"],
      requiresEnv: ["GEMINI_API_KEY", "GEMINI_TEXT_MODEL"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      maxOutputTokens: config.analysisSelectionOutputTokens * 4,
      timeoutSec: config.analysisTimeoutSec,
      notes: "Reasoning-capable default model; re-verify reasoning if GEMINI_TEXT_MODEL is overridden.",
    },
    {
      id: "openrouter-text",
      provider: "openrouter",
      model: config.openrouterTextModel,
      capabilities: ["text_generation", "structured_output", "research"],
      requiresEnv: ["OPENROUTER_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.analysisTimeoutSec,
      notes: "Model is env-configurable (OPENROUTER_TEXT_MODEL); capabilities declared for the text-analysis use case.",
    },
    {
      id: "groq-text",
      provider: "groq",
      model: config.groqTextModel,
      capabilities: ["text_generation", "structured_output", "reasoning", "research"],
      requiresEnv: ["GROQ_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      maxOutputTokens: config.analysisGroqTotalTokens,
      timeoutSec: config.analysisTimeoutSec,
      notes: "gpt-oss default is a reasoning model; re-verify if GROQ_TEXT_MODEL is overridden.",
    },
    {
      id: "nvidia-text",
      provider: "nvidia",
      model: config.nvidiaTextModel,
      capabilities: ["text_generation", "structured_output", "research"],
      requiresEnv: ["NVIDIA_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.analysisTimeoutSec,
      notes: "Additional OpenAI-compatible provider; used only when ANALYSIS_PROVIDERS lists nvidia.",
    },
    // --- Speech to text ------------------------------------------------
    {
      id: "groq-whisper",
      provider: "groq",
      model: config.groqTranscribeModel,
      capabilities: ["speech_to_text"],
      requiresEnv: ["GROQ_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.transcribeTimeoutSec,
    },
    // --- Text to speech (audio router order: gemini, openai, fish) -----
    {
      id: "gemini-tts",
      provider: "gemini",
      model: config.ttsGeminiModel,
      capabilities: ["text_to_speech"],
      requiresEnv: ["GEMINI_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.audioRequestTimeoutSec,
    },
    {
      id: "openai-tts",
      provider: "openai",
      model: config.openaiTtsModel,
      capabilities: ["text_to_speech"],
      requiresEnv: ["OPENAI_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.audioRequestTimeoutSec,
    },
    {
      id: "fish-tts",
      provider: "fish",
      model: config.fishTtsModel,
      capabilities: ["text_to_speech"],
      requiresEnv: ["FISH_API_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      timeoutSec: config.audioRequestTimeoutSec,
      notes: "Free developer-tier default model; paid tiers exist if FISH_TTS_MODEL is overridden.",
    },
    // --- Image generation (Phase 3: real documentary scene visuals) ------
    // VERIFIED against the Gemini API docs: POST /v1beta/models/{model}:
    // generateContent with generationConfig.responseModalities = ["TEXT",
    // "IMAGE"]; response parts carry inlineData {mimeType, base64}. Same
    // base URL + GEMINI_API_KEY as the text/TTS entries. Paid (no free
    // tier on the current pricing table) → gated by PAID_GENERATION_
    // ENABLED; the pipeline additionally requires DOCUMENTARY_IMAGE_GEN_
    // ENABLED and falls back to procedural cards on any failure.
    {
      id: "gemini-image",
      provider: "gemini",
      model: config.geminiImageModel || "unconfigured",
      capabilities: ["image_generation"],
      requiresEnv: ["GEMINI_API_KEY"],
      pricing: "paid",
      supportsAsyncTasks: false,
      timeoutSec: config.imageRequestTimeoutSec,
      notes: "Native Gemini image model (Nano Banana line). PNG output, SynthID-watermarked. Verify IMAGE_COST_PER_IMAGE_USD against current pricing.",
    },
    // --- Video generation (Phase 4: async submit → poll → retrieve) ------
    // VERIFIED against the Gemini API docs (Interactions API, GA June 2026):
    // POST /v1beta/interactions with background=true → immediate {id};
    // poll GET /v1beta/interactions/{id} (in_progress → completed/failed);
    // result steps[].content[] carry {type:"video", mime_type, data|uri}.
    // 3–15s clips, 9:16 supported, 720p default. Veo 3.1 preview is
    // deprecated (shutdown 2026-10-22) and NOT used. Paid: $0.07/s at 720p,
    // no free tier → PAID_GENERATION_ENABLED-gated; the pipeline also
    // requires DOCUMENTARY_VIDEO_GEN_ENABLED + a per-job wait budget.
    {
      id: "gemini-omni-video",
      provider: "gemini",
      model: config.geminiVideoModel || "unconfigured",
      capabilities: ["text_to_video", "image_to_video"],
      requiresEnv: ["GEMINI_API_KEY"],
      pricing: "paid",
      supportsAsyncTasks: true,
      timeoutSec: 60,
      notes: "Async: submit returns immediately; poll is bounded by VIDEO_GEN_MAX_WAIT_SEC. $0.07/s at 720p — verify VIDEO_COST_PER_SECOND_USD.",
    },
    // --- Music selection (NOT music generation) -------------------------
    {
      id: "b2-music-library",
      provider: "b2",
      model: "library",
      capabilities: ["music_selection"],
      requiresEnv: ["B2_ENDPOINT", "B2_KEY_ID", "B2_APPLICATION_KEY"],
      pricing: "unknown",
      supportsAsyncTasks: false,
      notes: "Self-hosted library in the user's own B2 bucket; selects existing licensed tracks.",
    },
    {
      id: "freetouse-music",
      provider: "freetouse",
      model: "library",
      capabilities: ["music_selection"],
      requiresEnv: [],
      pricing: "free",
      supportsAsyncTasks: false,
      notes: "Free public music library; no API key required.",
    },
  ];
}

/* ------------------------------------------------------------------ */
/* Selection                                                           */
/* ------------------------------------------------------------------ */

export type ModelRegistry = {
  /** All registered models, in priority order. */
  readonly models: readonly RegisteredModel[];
  /** Capability-aware selection with per-model rejection reasons. */
  selectModelsFor(capability: Capability, options?: SelectionOptions): SelectionResult;
  /** First eligible model (primary), or null when none. */
  selectModelFor(capability: Capability, options?: SelectionOptions): RegisteredModel | null;
  /** Dashboard view: every registered model for a capability + its status. */
  describeAvailability(capability: Capability, options?: SelectionOptions): Array<{
    model: RegisteredModel;
    status: "ready" | "missing_credentials" | "paid_disabled" | "incompatible" | "not_in_provider_order";
    missingEnv: string[];
  }>;
};

function envValue(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

/**
 * Single source of truth for "is this model usable right now" — the provider
 * order, credentials, and paid-gating checks. Both capability selection and
 * worker→provider assignment go through this so the two can never drift.
 * Returns null when the model is eligible, otherwise the exact rejection.
 */
export function evaluateModelAvailability(
  model: RegisteredModel,
  options: SelectionOptions = {},
): RejectedModel | null {
  const env = options.env ?? process.env;
  const paidEnabled = options.paidGenerationEnabled ?? config.paidGenerationEnabled;
  const orderFilter = options.onlyProviders ? new Set(options.onlyProviders) : null;

  if (orderFilter && !orderFilter.has(model.provider)) {
    return {
      model,
      reason: "not_in_provider_order",
      detail: `${model.provider} is not in the configured provider order for this capability`,
    };
  }
  const missingEnv = model.requiresEnv.filter((key) => envValue(env, key) === "");
  if (missingEnv.length) {
    return {
      model,
      reason: "missing_credentials",
      detail: `${model.provider}/${model.model} is not configured (missing: ${missingEnv.join(", ")})`,
      missingEnv,
    };
  }
  if (model.pricing === "paid" && !paidEnabled) {
    return {
      model,
      reason: "paid_disabled",
      detail: `${model.provider}/${model.model} is paid and PAID_GENERATION_ENABLED is off — no silent free→paid fallback`,
    };
  }
  return null;
}

export function createModelRegistry(models: readonly RegisteredModel[] = buildClipForgeRegistry()): ModelRegistry {
  const select = (capability: Capability, options: SelectionOptions = {}): SelectionResult => {
    const eligible: RegisteredModel[] = [];
    const rejected: RejectedModel[] = [];

    for (const model of models) {
      if (!model.capabilities.includes(capability)) {
        rejected.push({
          model,
          reason: "incompatible_capability",
          detail: `${model.provider}/${model.model} does not support ${capability} (supports: ${model.capabilities.join(", ")})`,
        });
        continue;
      }
      const unavailable = evaluateModelAvailability(model, options);
      if (unavailable) {
        rejected.push(unavailable);
        continue;
      }
      eligible.push(model);
    }
    return { capability, eligible, rejected };
  };

  return {
    models,
    selectModelsFor: select,
    selectModelFor: (capability, options) => select(capability, options).eligible[0] ?? null,
    describeAvailability: (capability, options) => {
      const { eligible, rejected } = select(capability, options);
      const eligibleIds = new Set(eligible.map((m) => m.id));
      return models
        .filter((m) => m.capabilities.includes(capability))
        .map((model) => {
          if (eligibleIds.has(model.id)) return { model, status: "ready" as const, missingEnv: [] };
          const rejection = rejected.find((r) => r.model.id === model.id);
          return {
            model,
            status: rejection?.reason === "missing_credentials" ? "missing_credentials" as const
              : rejection?.reason === "paid_disabled" ? "paid_disabled" as const
              : rejection?.reason === "not_in_provider_order" ? "not_in_provider_order" as const
              : "incompatible" as const,
            missingEnv: rejection?.missingEnv ?? [],
          };
        });
    },
  };
}

export type CapabilityRequirement = {
  /** The model must support ALL of these. */
  allOf: Capability[];
  /** AND at least one of these (when present). */
  anyOf?: Capability[];
};

function satisfiesRequirement(model: RegisteredModel, requirement: CapabilityRequirement): boolean {
  const caps = new Set(model.capabilities);
  for (const capability of requirement.allOf) {
    if (!caps.has(capability)) return false;
  }
  if (requirement.anyOf && !requirement.anyOf.some((capability) => caps.has(capability))) return false;
  return true;
}

export type RequirementSelection = { eligible: RegisteredModel[]; rejected: RejectedModel[] };

/**
 * General capability-aware selection used by the AI Director: pick the
 * best-ordered configured provider/model that satisfies an arbitrary
 * requirement (allOf + anyOf), applying the same credentials/paid/order
 * checks as single-capability selection.
 */
export function selectForRequirement(
  registry: ModelRegistry,
  requirement: CapabilityRequirement,
  options: SelectionOptions = {},
): RequirementSelection {
  const eligible: RegisteredModel[] = [];
  const rejected: RejectedModel[] = [];
  for (const model of registry.models) {
    if (!satisfiesRequirement(model, requirement)) {
      rejected.push({
        model,
        reason: "incompatible_capability",
        detail: `${model.provider}/${model.model} does not satisfy [${requirement.allOf.join(", ") || "—"}]${requirement.anyOf ? ` + one-of [${requirement.anyOf.join(", ")}]` : ""}`,
      });
      continue;
    }
    const unavailable = evaluateModelAvailability(model, options);
    if (unavailable) {
      rejected.push(unavailable);
      continue;
    }
    eligible.push(model);
  }
  return { eligible, rejected };
}

/** The shared production registry instance. */
export const modelRegistry = createModelRegistry();
