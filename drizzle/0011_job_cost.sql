-- Phase 5: per-job AI generation cost tracking (cost control).
-- Additive + idempotent: adds one nullable-safe defaulted column to jobs.
-- Reversible (drop the column) but no existing data or table is altered.
-- Existing rows get 0 (they had no tracked generation cost).

ALTER TABLE "jobs" ADD COLUMN IF NOT EXISTS "cost_usd" real DEFAULT 0;
