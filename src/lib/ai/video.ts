/**
 * ClipForge AI — provider-INDEPENDENT async video generation (Phase 4).
 *
 * Contract: SUBMIT → POLL → RETRIEVE, with only short non-blocking HTTP
 * calls (no long-blocking request — video generation takes minutes). The
 * caller bounds total wait (maxWaitSec); every provider is an implementation
 * of VideoGenProvider, so the engine/pipeline never depend on one vendor.
 *
 * Verified provider implementation: Gemini Omni Flash (`gemini-omni-1.2-
 * flash`) via the Interactions API (GA, June 2026), per the official docs:
 *   submit: POST {base}/interactions
 *           { model, input, background: true,
 *             response_format: { type: "video", aspect_ratio, duration,
 *                                delivery: "uri" } }
 *           → { id, status } immediately (non-blocking).
 *   poll:   GET {base}/interactions/{id}
 *           status: in_progress | completed | failed | cancelled
 *   result: steps[].content[] with { type: "video", mime_type, data(base64) }
 *           or { type: "video", mime_type, uri } (URI delivery for >4MB —
 *           download the URI, polling the file state if it reports
 *           PROCESSING).
 *   auth:   x-goog-api-key (same key as text/TTS/image).
 *
 * Pricing: $0.07 per second of 720p video (paid tier, no free tier) →
 * registry entry is "paid" and gated by PAID_GENERATION_ENABLED; the
 * pipeline additionally requires DOCUMENTARY_VIDEO_GEN_ENABLED.
 * Veo 3.1 preview is deprecated (shutdown 2026-10-22) — NOT used.
 */

import fsp from "node:fs/promises";
import { config } from "../config";
import { AppError } from "../errors";

/* ------------------------------------------------------------------ */
/* Provider-agnostic contract                                          */
/* ------------------------------------------------------------------ */

export type VideoGenSubmission = {
  /** Provider-side task id (the engine may persist it for resume). */
  providerTaskId: string;
  provider: string;
  model: string;
};

export type VideoPollState =
  | { status: "in_progress" }
  | { status: "failed"; error: string }
  | { status: "ready"; video: { base64?: string; uri?: string; mimeType: string } };

export type VideoGenProvider = {
  provider: string;
  model: string;
  /** Short, non-blocking submit. Returns the provider-side task id. */
  submit(prompt: string, options: { aspectRatio?: string; durationSec?: number }): Promise<VideoGenSubmission>;
  /** Short, non-blocking status check for a submission. */
  poll(submission: VideoGenSubmission): Promise<VideoPollState>;
};

export type VideoGenResult = {
  filePath: string;
  bytes: number;
  mimeType: string;
  provider: string;
  model: string;
  /** Requested clip duration (what the provider is billed for). */
  durationSec: number;
  /** Accounting cost (requested seconds × configured rate). */
  costUsd: number;
  /** Wall-clock seconds spent polling (for the per-job wait budget). */
  waitSec: number;
};

/* ------------------------------------------------------------------ */
/* Pure helpers                                                        */
/* ------------------------------------------------------------------ */

/** Omni accepts whole-second durations 3–15s; clamp anything else. */
export function clampVideoDuration(targetSec: number): number {
  const n = Math.round(Number.isFinite(targetSec) ? targetSec : 0);
  return Math.min(15, Math.max(3, n));
}

/** Scene visualPrompt → video generation prompt (no on-screen text). */
export function buildVideoPrompt(visualPrompt: string, styleSuffix = "continuous smooth documentary shot, cinematic lighting, 9:16 vertical video"): string {
  const base = visualPrompt.trim().replace(/\s+/g, " ");
  if (!base) return "";
  return `${base}. ${styleSuffix}. No on-screen text, no captions, no watermarks.`;
}

/** MP4 files start with a size field + "ftyp" brand at offset 4. */
export function looksLikeMp4(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  return buffer.subarray(4, 8).toString("ascii") === "ftyp";
}

/** Pure decision: try video generation only when everything is enabled,
 *  credentials exist, there is a prompt, AND the job's wait budget remains. */
export function shouldTryVideoGeneration(options: {
  videoGenEnabled: boolean;
  paidGenerationEnabled: boolean;
  apiKey: string;
  visualPrompt: string;
  jobWaitRemainingSec: number;
  maxWaitSec: number;
}): boolean {
  return (
    options.videoGenEnabled
    && options.paidGenerationEnabled
    && options.apiKey.trim().length > 0
    && options.visualPrompt.trim().length > 0
    && options.jobWaitRemainingSec > 0
    && options.maxWaitSec > 0
  );
}

/** Extract the video output part from an Interactions response (pure). */
export function extractVideoFromInteraction(body: {
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; mime_type?: string; mimeType?: string; data?: string; uri?: string }>;
  }>;
  status?: string;
}): { base64?: string; uri?: string; mimeType: string } | null {
  for (const step of body.steps ?? []) {
    if (step.type !== "model_output") continue;
    for (const part of step.content ?? []) {
      if (part.type !== "video") continue;
      const mimeType = (part.mime_type ?? part.mimeType ?? "video/mp4").toLowerCase();
      if (part.data && part.data.length > 0) return { base64: part.data, mimeType };
      if (part.uri && part.uri.length > 0) return { uri: part.uri, mimeType };
    }
  }
  return null;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------------------ */
/* Gemini Interactions API provider (verified)                         */
/* ------------------------------------------------------------------ */

type GeminiInteractionBody = {
  id?: string;
  status?: string;
  steps?: Array<{
    type?: string;
    content?: Array<{ type?: string; mime_type?: string; mimeType?: string; data?: string; uri?: string }>;
  }>;
  error?: { message?: string; status?: string };
};

/**
 * The verified Gemini implementation of the provider-agnostic contract.
 * `background: true` is used when the API accepts it (the non-blocking
 * pattern from the docs); if the model rejects background mode (400), the
 * submit falls back to a single bounded foreground call.
 */
export function createGeminiVideoProvider(options: {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  foregroundTimeoutSec?: number;
  fetchImpl?: typeof fetch;
} = {}): VideoGenProvider {
  const apiKey = options.apiKey ?? config.geminiApiKey;
  const baseUrl = (options.baseUrl ?? config.geminiBaseUrl).replace(/\/+$/, "");
  const model = options.model ?? config.geminiVideoModel;
  const doFetch = options.fetchImpl ?? fetch;

  const post = async (body: Record<string, unknown>, timeoutSec: number): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
    try {
      return await doFetch(`${baseUrl}/interactions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (error) {
      throw new AppError("download_failed", `Video provider unreachable: ${(error as Error).message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  };

  const get = async (id: string, timeoutSec: number): Promise<Response> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
    try {
      return await doFetch(`${baseUrl}/interactions/${encodeURIComponent(id)}`, {
        method: "GET",
        headers: { "x-goog-api-key": apiKey },
        signal: controller.signal,
      });
    } catch (error) {
      throw new AppError("download_failed", `Video provider unreachable: ${(error as Error).message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
  };

  const request = async (
    prompt: string,
    aspectRatio: string,
    durationSec: number,
    background: boolean,
  ): Promise<{ response: Response; body: GeminiInteractionBody }> => {
    const response = await post(
      {
        model,
        input: prompt,
        background,
        response_format: {
          type: "video",
          aspect_ratio: aspectRatio,
          duration: `${durationSec}s`,
          delivery: "uri",
        },
      },
      background ? 60 : (options.foregroundTimeoutSec ?? config.videoGenForegroundTimeoutSec),
    );
    let body: GeminiInteractionBody = {};
    try {
      body = (await response.json()) as GeminiInteractionBody;
    } catch {
      // Non-JSON body (rare) — surfaced below via status.
    }
    return { response, body };
  };

  return {
    provider: "gemini",
    model,
    async submit(prompt, submitOptions) {
      const trimmed = prompt.trim();
      if (!apiKey) throw new AppError("missing_api_key", "Video generation requires GEMINI_API_KEY.");
      if (!trimmed) throw new AppError("bad_request", "No prompt to generate a video from.");
      const aspectRatio = submitOptions.aspectRatio ?? "9:16";
      const durationSec = clampVideoDuration(submitOptions.durationSec ?? 10);

      let { response, body } = await request(trimmed, aspectRatio, durationSec, true);
      if (!response.ok && response.status === 400 && body.id === undefined) {
        // Background mode rejected for this model → bounded foreground call.
        ({ response, body } = await request(trimmed, aspectRatio, durationSec, false));
      }
      if (!response.ok) {
        const detail = `${body.error?.message ?? ""} ${await response.text().catch(() => "")}`.slice(0, 300);
        throw new AppError(response.status === 429 ? "rate_limited" : "invalid_ai_output",
          `Video submit failed (${response.status}): ${detail}`,
          { retryable: response.status === 429 || response.status >= 500 });
      }
      if (!body.id) {
        throw new AppError("invalid_ai_output", "Video provider returned no interaction id.", { retryable: true });
      }
      return { providerTaskId: body.id, provider: "gemini", model };
    },

    async poll(submission) {
      const response = await get(submission.providerTaskId, 60);
      if (!response.ok) {
        throw new AppError(response.status === 429 ? "rate_limited" : "invalid_ai_output",
          `Video poll failed (${response.status}).`,
          { retryable: response.status === 429 || response.status >= 500 });
      }
      const body = (await response.json()) as GeminiInteractionBody;
      switch (body.status) {
        case "completed": {
          const video = extractVideoFromInteraction(body);
          if (!video) throw new AppError("invalid_ai_output", "Completed video interaction had no video part.", { retryable: false });
          return { status: "ready", video };
        }
        case "failed":
          return { status: "failed", error: body.error?.message ?? "provider reported failure" };
        case "cancelled":
          return { status: "failed", error: "provider cancelled the task" };
        case "in_progress":
        case "requires_action":
        default:
          return { status: "in_progress" };
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* Orchestration: submit → poll (bounded) → retrieve → verify          */
/* ------------------------------------------------------------------ */

/**
 * Generate one video clip, end to end. Bounded by maxWaitSec (never an
 * unbounded wait), every HTTP hop is short, and the output is verified
 * (MP4 magic + minimum size) before being written. Throws AppError on any
 * failure — the caller falls back (images → procedural cards).
 */
export async function generateVideo(options: {
  prompt: string;
  outPath: string;
  /** Provider-agnostic injection point (tests + future providers). */
  provider?: VideoGenProvider;
  aspectRatio?: string;
  durationSec?: number;
  maxWaitSec?: number;
  pollIntervalMs?: number;
  minBytes?: number;
  costPerSecondUsd?: number;
  fetchImpl?: typeof fetch;
  /** Test hook: replace the polling sleep. */
  sleepImpl?: (ms: number) => Promise<void>;
}): Promise<VideoGenResult> {
  const provider = options.provider ?? createGeminiVideoProvider({ fetchImpl: options.fetchImpl });
  const maxWaitSec = options.maxWaitSec ?? config.videoGenMaxWaitSec;
  const pollIntervalMs = options.pollIntervalMs ?? (config.videoGenPollIntervalSec * 1000);
  const minBytes = options.minBytes ?? config.videoMinBytes;
  const costPerSecondUsd = options.costPerSecondUsd ?? config.videoCostPerSecondUsd;
  const doSleep = options.sleepImpl ?? sleep;
  const durationSec = clampVideoDuration(options.durationSec ?? 10);

  const startedAt = Date.now();
  const submission = await provider.submit(options.prompt, {
    aspectRatio: options.aspectRatio ?? "9:16",
    durationSec,
  });

  let state: VideoPollState = { status: "in_progress" };
  // The submit itself may have completed instantly (fast model / cache);
  // the loop polls at least once to confirm.
  for (;;) {
    state = await provider.poll(submission);
    if (state.status !== "in_progress") break;
    const elapsedSec = (Date.now() - startedAt) / 1000;
    if (elapsedSec >= maxWaitSec) {
      throw new AppError("interrupted",
        `Video generation exceeded the ${maxWaitSec}s wait budget (still in progress).`,
        { retryable: false });
    }
    await doSleep(pollIntervalMs);
  }
  if (state.status === "failed") {
    throw new AppError("invalid_ai_output", `Video generation failed: ${state.error}`, { retryable: false });
  }

  const waitSec = (Date.now() - startedAt) / 1000;
  let buffer: Buffer;
  if (state.video.base64) {
    buffer = Buffer.from(state.video.base64, "base64");
  } else if (state.video.uri) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 120_000);
    let response: Response;
    try {
      const doFetch = options.fetchImpl ?? fetch;
      response = await doFetch(state.video.uri, { signal: controller.signal });
    } catch (error) {
      throw new AppError("download_failed", `Failed to download generated video: ${(error as Error).message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      throw new AppError("download_failed", `Video download failed (${response.status}).`, { retryable: true });
    }
    buffer = Buffer.from(await response.arrayBuffer());
  } else {
    throw new AppError("invalid_ai_output", "Video provider returned no retrievable video data.", { retryable: false });
  }

  if (!looksLikeMp4(buffer) || buffer.length < minBytes) {
    throw new AppError("invalid_ai_output", `Generated video failed verification (${buffer.length} bytes).`, { retryable: false });
  }
  await fsp.writeFile(options.outPath, buffer);
  return {
    filePath: options.outPath,
    bytes: buffer.length,
    mimeType: state.video.mimeType || "video/mp4",
    provider: provider.provider,
    model: provider.model,
    durationSec,
    costUsd: Math.round(durationSec * costPerSecondUsd * 1000) / 1000,
    waitSec: Math.round(waitSec * 10) / 10,
  };
}
