/**
 * ClipForge AI — shared capability vocabulary.
 *
 * This is the single source of truth for what a provider/model CAN DO. The
 * capability registry (./registry.ts) and the specialist worker contracts
 * (./contracts.ts) are both expressed in these terms, so model selection is
 * always capability-aware: a text-only model can never be assigned to image
 * generation, and a fallback is only ever another provider that supports the
 * SAME capability.
 *
 * Nothing here calls a provider. It is pure vocabulary.
 */

export const CAPABILITIES = [
  /** General prose / commentary generation. */
  "text_generation",
  /** Chain-of-thought models (hidden reasoning tokens). */
  "reasoning",
  /** Open-ended subject research and source synthesis. */
  "research",
  /** Constrained JSON / schema-following output. */
  "structured_output",
  /** Understands images/video frames as input. */
  "vision",
  /** Text → still image. */
  "image_generation",
  /** Edit/compose an existing image. */
  "image_editing",
  /** First-frame image → short video clip. */
  "image_to_video",
  /** Text → short video clip. */
  "text_to_video",
  /** Audio → transcript (Whisper-family). */
  "speech_to_text",
  /** Text → narration audio. */
  "text_to_speech",
  /** Generate music (NOT library selection). */
  "music_generation",
  /** Select an existing licensed track from a library (B2 / Free To Use). */
  "music_selection",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

export function isCapability(value: unknown): value is Capability {
  return typeof value === "string" && (CAPABILITIES as readonly string[]).includes(value);
}

/**
 * Pricing knowledge, kept deliberately conservative.
 *
 * - "free": a verified free API tier (or no key needed at all).
 * - "paid": usage costs money.
 * - "unknown": we do not claim a price. Free-first selection treats
 *   "unknown" as ALLOWED (it may be a free tier we have not verified) but
 *   never REORDERS it ahead of a verified free provider, and a "paid"
 *   provider is never selected unless paid usage is explicitly enabled.
 *
 * Never mark a provider "free" because its consumer app is free — only a
 * verified API tier counts.
 */
export type ProviderPricing = "free" | "paid" | "unknown";
