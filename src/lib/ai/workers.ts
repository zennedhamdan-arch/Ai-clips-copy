/**
 * ClipForge AI — specialist worker adapters (Phase 2).
 *
 * These are REAL adapters over the existing provider routers — not renamed
 * calls: each one maps the production task contract (params → worker input),
 * runs the actual router with its existing provider order / retries /
 * verification intact, validates the result, and reports output references.
 *
 * Test hooks follow the established DI pattern (the audio router's
 * providersOverride/verifyOverride, analyze's callOverride) so tests are
 * mock-only while production uses the real providers.
 */

import fsp from "node:fs/promises";
import path from "node:path";
import { AppError } from "../errors";
import { generateNarration, selectMusic, type NarrationOptions } from "../audio/router";
import { requestStructuredJson, type CallProviderOverride } from "../analyze";
import type { ExecutorContext, ExecutorOutput, EngineTask } from "./workflow";

type VoiceParams = { text: string; outPath: string; voice?: string | null };

/**
 * Voice Specialist — narration via the shared TTS router
 * (gemini → openai → fish order, bounded retries, ffprobe verification).
 */
export function createVoiceWorker(overrides: {
  generate?: (options: NarrationOptions) => Promise<{ providerId: string; filePath: string; bytes: number; durationSec: number; contentType: string }>;
  providersOverride?: NarrationOptions["providersOverride"];
  verifyOverride?: NarrationOptions["verifyOverride"];
} = {}) {
  const generate = overrides.generate ?? generateNarration;
  return {
    role: "voice" as const,
    async execute(task: EngineTask, ctx: ExecutorContext): Promise<ExecutorOutput> {
      const params = (task.params ?? {}) as Partial<VoiceParams>;
      if (!params.text || !params.outPath) {
        throw new AppError("bad_request", "voice task requires params { text, outPath }", { status: 400 });
      }
      const result = await generate({
        text: params.text,
        outPath: params.outPath,
        voice: params.voice ?? null,
        jobId: ctx.jobId,
        providersOverride: overrides.providersOverride,
        verifyOverride: overrides.verifyOverride,
      });
      if (!result.filePath) throw new AppError("audio_error", "voice worker produced no file", { retryable: true });
      return { outputRefs: [result.filePath] };
    },
    validate(outputRefs: string[]): void {
      if (!outputRefs.length) throw new AppError("audio_error", "voice worker output is empty", { retryable: true });
    },
  };
}

type MusicParams = { topic?: string; mood?: string; energy?: "low" | "medium" | "high"; durationSec: number; outPath: string };

/**
 * Music Specialist — background track via the shared music router
 * (b2 library → Free To Use). Music is optional: when no provider can
 * supply a track the task completes with no output and the production
 * renders without music (existing behavior).
 */
export function createMusicWorker(overrides: {
  select?: typeof selectMusic;
} = {}) {
  const select = overrides.select ?? selectMusic;
  return {
    role: "music" as const,
    async execute(task: EngineTask, ctx: ExecutorContext): Promise<ExecutorOutput> {
      const params = (task.params ?? {}) as Partial<MusicParams>;
      if (!params.durationSec || !params.outPath) {
        throw new AppError("bad_request", "music task requires params { durationSec, outPath }", { status: 400 });
      }
      const result = await select({
        topic: params.topic,
        mood: params.mood,
        energy: params.energy,
        durationSec: params.durationSec,
        outPath: params.outPath,
        jobId: ctx.jobId,
      });
      return { outputRefs: result ? [result.filePath] : [] };
    },
  };
}

type StructuredParams = { system: string; user: string; schema: Record<string, unknown>; outPath: string; outputTokenLimit?: number };

/**
 * Structured-text Specialist — research / scripting / planning decisions via
 * the existing structured-JSON router (ANALYSIS_PROVIDERS order, bounded
 * chain, schema gate). The accepted JSON is persisted to params.outPath so
 * downstream tasks consume an artifact, not a side channel.
 */
export function createStructuredTextWorker(overrides: {
  request?: typeof requestStructuredJson;
  callOverride?: CallProviderOverride;
  /** Acceptance gate applied to the extracted JSON (schema-level). */
  validate?: (value: unknown) => unknown;
} = {}) {
  const request = overrides.request ?? requestStructuredJson;
  return {
    role: "structured_text" as const,
    async execute(task: EngineTask, ctx: ExecutorContext): Promise<ExecutorOutput> {
      const params = (task.params ?? {}) as Partial<StructuredParams>;
      if (!params.system || !params.user || !params.schema || !params.outPath) {
        throw new AppError("bad_request", "structured-text task requires params { system, user, schema, outPath }", { status: 400 });
      }
      const result = await request({
        system: params.system,
        user: params.user,
        schema: params.schema,
        outputTokenLimit: params.outputTokenLimit,
        validate: overrides.validate,
        callOverride: overrides.callOverride,
      });
      await fsp.mkdir(path.dirname(params.outPath), { recursive: true });
      await fsp.writeFile(params.outPath, result.content, "utf8");
      return { outputRefs: [params.outPath] };
    },
    validate(outputRefs: string[]): void {
      if (!outputRefs.length) throw new AppError("invalid_ai_output", "structured-text worker produced no artifact", { retryable: true });
    },
  };
}
