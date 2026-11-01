/**
 * Narration speed control (borrowed from MoneyPrinterTurbo's "voiceover
 * speed"): the TTS provider renders at normal pace and the pipeline applies
 * an FFmpeg `atempo` filter when transcoding the narration to MP3.
 * atempo is stable in 0.5x-2.0x, so rates are clamped to that range and
 * 1.0 means "normal speed" (no filter applied).
 */
export const NARRATION_RATE_MIN = 0.5;
export const NARRATION_RATE_MAX = 2.0;
export const NARRATION_RATE_DEFAULT = 1.0;

export function normalizeNarrationRate(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return NARRATION_RATE_DEFAULT;
  const clamped = Math.min(NARRATION_RATE_MAX, Math.max(NARRATION_RATE_MIN, n));
  return Math.round(clamped * 100) / 100;
}
