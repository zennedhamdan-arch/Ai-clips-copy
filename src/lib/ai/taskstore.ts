/**
 * ClipForge AI — workflow checkpoint persistence (Phase 2).
 *
 * The WorkflowEngine is pure (no I/O); THIS module is the thin I/O adapter
 * that stores its checkpoint in Postgres (job_workflow = the exact
 * snapshot, job_tasks = per-task rows for the dashboard). Keeping the
 * engine pure means checkpoints are exact and testable, and the single
 * in-process worker simply saves after each state change and restores
 * after a restart.
 *
 * Idempotency: task ids are stable (task_${jobId}_${slug}), so re-saving a
 * checkpoint after a crash never duplicates rows — it upserts.
 */

import { eq } from "drizzle-orm";
import { db } from "@/db";
import { jobTasks, jobWorkflow, type JobTaskRow } from "@/db/schema";
import type { EngineTask, WorkflowSnapshot } from "./workflow";

export type JobTaskStatus = EngineTask["status"];

/** Pure: map engine tasks to DB rows (no I/O — unit-testable). */
export function taskRowsFromSnapshot(snapshot: WorkflowSnapshot): JobTaskRow[] {
  const now = new Date();
  return snapshot.tasks.map((task) => ({
    id: task.id,
    jobId: snapshot.jobId,
    slug: taskSlug(task.id, snapshot.jobId),
    workerRole: task.workerRole,
    provider: task.provider,
    model: task.model,
    paid: task.paid === true,
    optional: task.optional === true,
    status: task.status,
    attempts: task.attempts,
    error: task.error,
    estimatedCostUsd: task.estimatedCostUsd,
    actualCostUsd: task.actualCostUsd,
    dependsOn: task.dependsOn as JobTaskRow["dependsOn"],
    createdAt: task.createdAt ? new Date(task.createdAt) : now,
    updatedAt: task.updatedAt ? new Date(task.updatedAt) : now,
  }));
}

/** Pure: the slug suffix of a task id (task_${jobId}_${slug} → slug). */
export function taskSlug(taskId: string, jobId: string): string {
  const prefix = `task_${jobId}_`;
  return taskId.startsWith(prefix) ? taskId.slice(prefix.length) : taskId;
}

/**
 * Persist the full checkpoint for a job (idempotent: replaces the previous
 * rows for this job). Called after every engine state change in the
 * pipeline integration — cheap: one small table, one job at a time
 * (MAX_CONCURRENT_JOBS=1).
 */
export async function saveWorkflowCheckpoint(snapshot: WorkflowSnapshot): Promise<void> {
  const rows = taskRowsFromSnapshot(snapshot);
  await db.transaction(async (tx) => {
    await tx.delete(jobTasks).where(eq(jobTasks.jobId, snapshot.jobId));
    if (rows.length) await tx.insert(jobTasks).values(rows);
    await tx
      .insert(jobWorkflow)
      .values({ jobId: snapshot.jobId, snapshot: snapshot as unknown as Record<string, unknown>, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: jobWorkflow.jobId,
        set: { snapshot: snapshot as unknown as Record<string, unknown>, updatedAt: new Date() },
      });
  });
}

/** Load the exact checkpoint for a job (null = never planned). */
export async function loadWorkflowCheckpoint(jobId: string): Promise<WorkflowSnapshot | null> {
  const [row] = await db.select().from(jobWorkflow).where(eq(jobWorkflow.jobId, jobId)).limit(1);
  if (!row) return null;
  const snapshot = row.snapshot as unknown as WorkflowSnapshot;
  if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.tasks)) return null;
  return snapshot;
}

/** Per-task rows for the dashboard (independent of the snapshot row). */
export async function listJobTasks(jobId: string): Promise<JobTaskRow[]> {
  return db.select().from(jobTasks).where(eq(jobTasks.jobId, jobId)).orderBy(jobTasks.id).limit(500);
}
