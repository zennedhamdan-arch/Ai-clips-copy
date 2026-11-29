import { AppError } from "./errors";
import { createJob } from "./jobs";
import { classifyVideoSourceUrl } from "./video-source";
import { normalizeWhisperLanguage } from "./transcribe";
import { validatePublicVideoUrl } from "./url-safety";
import { normalizeOutputFormat } from "./output-format";
import { validateMusicReference } from "./music";
import { deleteObject } from "./object-storage";
import { assertTopic } from "./documentary-ai";
import { normalizeJobMode } from "./types";

/**
 * Job-creation request body — shared by the Web UI (POST /api/jobs) and the
 * external API (POST /api/v1/jobs) so both surfaces create jobs through one
 * code path with identical behavior.
 */
export type CreateJobRequestBody = {
  url?: string;
  topic?: string;
  topicText?: string;
  requestedClips?: number;
  maxClipSec?: number;
  subtitlesEnabled?: boolean;
  language?: string;
  outputFormat?: string;
  musicObjectKey?: string;
  musicFileName?: string;
  mediaMode?: "none" | "manual" | "auto";
  musicAssetIds?: string[];
  soundEffectAssetIds?: string[];
  mode?: string;
  targetSec?: number;
  /** Narration speed 0.5-2.0 for movie/documentary (1 = normal pace). */
  narrationRate?: number;
  /** Caption style preset: default | large | center | clean. */
  captionStyle?: string;
};

/**
 * Create a queued job from a request body:
 *   - mode "documentary"      → from an idea/topic (no video source)
 *   - mode "movie_explainer"  → from a direct media URL
 *   - mode "clips" (default)  → the original Video -> Shorts URL flow
 *
 * A pending music upload is cleaned up if job creation fails.
 */
export async function createJobFromBody(body: CreateJobRequestBody): Promise<string> {
  let pendingMusicKey: string | null = null;
  try {
    const mode = normalizeJobMode(body.mode);

    if (mode === "documentary") {
      const topic = assertTopic(body.topic);
      const topicText = typeof body.topicText === "string" ? body.topicText.slice(0, 30_000) : null;
      return await createJob({
        sourceType: "idea",
        sourceName: topic,
        mode,
        topic,
        topicText,
        targetSec: body.targetSec,
        subtitlesEnabled: body.subtitlesEnabled,
        outputFormat: normalizeOutputFormat(body.outputFormat),
        mediaMode: body.mediaMode,
        narrationRate: body.narrationRate,
        captionStyle: body.captionStyle,
      });
    }

    const url = (body.url ?? "").trim();
    if (!url) throw new AppError("bad_request", "Paste a video URL first.", { status: 400 });
    if (url.length > 2048) throw new AppError("bad_request", "That URL is too long.", { status: 400 });

    const sourceType = classifyVideoSourceUrl(url);
    const validatedUrl = await validatePublicVideoUrl(url);
    const music = validateMusicReference(body.musicObjectKey, body.musicFileName);
    pendingMusicKey = music.objectKey;

    const fileName = decodeURIComponent(validatedUrl.pathname.split("/").pop() || "video.mp4");
    const jobId = await createJob({
      sourceType,
      sourceName: fileName,
      sourceUrl: validatedUrl.href,
      requestedClips: body.requestedClips,
      maxClipSec: body.maxClipSec,
      subtitlesEnabled: body.subtitlesEnabled,
      language: normalizeWhisperLanguage(body.language) ?? null,
      outputFormat: normalizeOutputFormat(body.outputFormat),
      musicObjectKey: music.objectKey,
      musicFileName: music.fileName,
      mediaMode: body.mediaMode,
      musicAssetIds: body.musicAssetIds,
      soundEffectAssetIds: body.soundEffectAssetIds,
      mode,
      targetSec: body.targetSec,
      narrationRate: body.narrationRate,
      captionStyle: body.captionStyle,
    });
    pendingMusicKey = null;

    return jobId;
  } catch (error) {
    if (pendingMusicKey) await deleteObject(pendingMusicKey).catch(() => undefined);
    throw error;
  }
}
