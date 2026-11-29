ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "narration_rate" real;
--> statement-breakpoint
ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "caption_style" text;
