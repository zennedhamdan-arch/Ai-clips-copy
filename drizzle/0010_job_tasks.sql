-- Phase 2: AI Director workflow checkpoints + per-task visibility.
-- Idempotent (IF NOT EXISTS) and additive only: no existing table is
-- altered, so this migration is safe to re-run and trivially reversible
-- (reversal = drop the two tables below, which are new in this phase).

CREATE TABLE IF NOT EXISTS "job_tasks" (
  "id" text PRIMARY KEY NOT NULL,
  "job_id" text NOT NULL REFERENCES "jobs"("id") ON DELETE CASCADE,
  "slug" text NOT NULL,
  "worker_role" text NOT NULL,
  "provider" text,
  "model" text,
  "paid" boolean NOT NULL DEFAULT false,
  "optional" boolean NOT NULL DEFAULT false,
  "status" text NOT NULL DEFAULT 'pending',
  "attempts" integer NOT NULL DEFAULT 0,
  "error" text,
  "estimated_cost_usd" real,
  "actual_cost_usd" real,
  "depends_on" jsonb,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "job_tasks_job_id_idx" ON "job_tasks" USING btree ("job_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "job_workflow" (
  "job_id" text PRIMARY KEY NOT NULL REFERENCES "jobs"("id") ON DELETE CASCADE,
  "snapshot" jsonb NOT NULL,
  "updated_at" timestamp with time zone NOT NULL DEFAULT now()
);
