/**
 * ClipForge AI — real image generation (Phase 3).
 *
 * Provider: Gemini native image model ("Nano Banana" line), verified
 * against the official Gemini API docs:
 *   POST {GEMINI_BASE_URL}/models/{model}:generateContent
 *   headers: x-goog-api-key
 *   body:    { contents:[{parts:[{text}]}],
 *             generationConfig:{ responseModalities:["TEXT","IMAGE"] } }
 *   result:  candidates[0].content.parts[].inlineData {mimeType, data(base64)}
 *
 * Same base URL + API key the app already uses for text/TTS. The model is
 * priced "paid" (no free tier on the current pricing table), so selection
 * is gated by PAID_GENERATION_ENABLED via the capability registry, and the
 * pipeline only calls this when DOCUMENTARY_IMAGE_GEN_ENABLED is also on.
 * On any failure the caller falls back to the procedural FFmpeg cards —
 * image generation must never sink a production.
 */

import fsp from "node:fs/promises";
import { config } from "../config";
import { AppError } from "../errors";

export type ImageGenResult = {
  filePath: string;
  mimeType: string;
  bytes: number;
  provider: string;
  model: string;
  /** Accounting cost for this image (provider-declared price). */
  costUsd: number;
};

type GeminiPart = {
  text?: string;
  inlineData?: { mimeType?: string; data?: string } | null;
  /** Some response variants use snake_case. */
  inline_data?: { mime_type?: string; data?: string } | null;
};

export type GeminiImageResponse = {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  error?: { message?: string };
};

/**
 * Turn a scene's visualPrompt into a generation prompt. The pipeline's
 * prompts are already scene descriptions; we add the documentary style and
 * an explicit "no text" guard (burned captions are added by FFmpeg later —
 * AI-rendered text would fight the caption layer).
 */
export function buildSceneImagePrompt(visualPrompt: string, styleSuffix = "cinematic documentary still, 9:16 vertical composition"): string {
  const base = visualPrompt.trim().replace(/\s+/g, " ");
  if (!base) return "";
  return `${base}. ${styleSuffix}. No text, no captions, no watermarks in the image.`;
}

/**
 * Pure decision used by the pipeline: try real image generation only when
 * the dedicated flag AND the paid gate are both on, a key exists, and the
 * scene actually has a visual prompt.
 */
export function shouldTryImageGeneration(options: {
  documentaryImageGenEnabled: boolean;
  paidGenerationEnabled: boolean;
  apiKey: string;
  visualPrompt: string;
}): boolean {
  return (
    options.documentaryImageGenEnabled
    && options.paidGenerationEnabled
    && options.apiKey.trim().length > 0
    && options.visualPrompt.trim().length > 0
  );
}

/** PNG (89 50 4E 47 0D 0A 1A 0A) or JPEG (FF D8 FF) magic bytes. */
export function looksLikeImage(buffer: Buffer): boolean {
  if (buffer.length < 12) return false;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return true;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return true;
  return false;
}

/** Extract the first image part from a generateContent response (pure). */
export function extractImageFromResponse(body: GeminiImageResponse): { mimeType: string; base64: string } | null {
  for (const candidate of body.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      const camel = part.inlineData;
      const snake = part.inline_data;
      const data = camel?.data ?? snake?.data;
      const declared = (camel?.mimeType ?? snake?.mime_type ?? "image/png").toLowerCase();
      if (data && data.length > 0 && declared.startsWith("image/")) {
        return { mimeType: declared, base64: data };
      }
    }
  }
  return null;
}

/**
 * Generate one scene image and write it to outPath. Throws AppError on any
 * failure (retryable flags guide the pipeline's fallback/bounded retry).
 */
export async function generateSceneImage(options: {
  prompt: string;
  outPath: string;
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  timeoutSec?: number;
  minBytes?: number;
  costPerImageUsd?: number;
  /** Test hook: inject a fake fetch (same signature, subset used). */
  fetchImpl?: typeof fetch;
}): Promise<ImageGenResult> {
  const apiKey = options.apiKey ?? config.geminiApiKey;
  const baseUrl = options.baseUrl ?? config.geminiBaseUrl;
  const model = options.model ?? config.geminiImageModel;
  const timeoutSec = options.timeoutSec ?? config.imageRequestTimeoutSec;
  const minBytes = options.minBytes ?? config.imageMinBytes;
  const prompt = options.prompt.trim();
  if (!apiKey) throw new AppError("missing_api_key", "Image generation requires GEMINI_API_KEY.");
  if (!prompt) throw new AppError("bad_request", "No visual prompt to generate an image from.");

  const url = `${baseUrl.replace(/\/+$/, "")}/models/${encodeURIComponent(model)}:generateContent`;
  const doFetch = options.fetchImpl ?? fetch;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000);
  let response: Response;
  try {
    response = await doFetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      }),
      signal: controller.signal,
    });
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    throw new AppError(aborted ? "invalid_ai_output" : "download_failed",
      aborted ? `Image generation timed out after ${timeoutSec}s.` : `Image provider unreachable: ${(error as Error).message}`,
      { retryable: true });
  } finally {
    clearTimeout(timer);
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    if (response.status === 429) {
      throw new AppError("rate_limited", `Image provider rate limit (429): ${detail}`, { retryable: true });
    }
    if (response.status === 401 || response.status === 403) {
      throw new AppError("missing_api_key", `Image provider rejected credentials (${response.status}).`, { retryable: false });
    }
    throw new AppError("invalid_ai_output", `Image provider error (${response.status}): ${detail}`, {
      retryable: response.status >= 500,
    });
  }

  let body: GeminiImageResponse;
  try {
    body = (await response.json()) as GeminiImageResponse;
  } catch {
    throw new AppError("invalid_ai_output", "Image provider returned a non-JSON body.", { retryable: true });
  }
  const image = extractImageFromResponse(body);
  if (!image) {
    const reason = body.candidates?.[0]?.finishReason ? ` (finishReason=${body.candidates[0].finishReason})` : "";
    throw new AppError("invalid_ai_output", `Image model returned no image part${reason}.`, { retryable: true });
  }
  const buffer = Buffer.from(image.base64, "base64");
  if (!looksLikeImage(buffer) || buffer.length < minBytes) {
    throw new AppError("invalid_ai_output", `Generated image failed verification (${buffer.length} bytes).`, { retryable: true });
  }
  await fsp.writeFile(options.outPath, buffer);
  return {
    filePath: options.outPath,
    mimeType: image.mimeType,
    bytes: buffer.length,
    provider: "gemini",
    model,
    costUsd: options.costPerImageUsd ?? config.imageCostPerImageUsd,
  };
}
