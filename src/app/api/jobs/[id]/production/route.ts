import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { jobWorkflow, jobs } from "@/db/schema";
import { AppError, toErrorPayload } from "@/lib/errors";
import { buildProductionPlan } from "@/lib/ai/plan";
import { listJobTasks, loadWorkflowCheckpoint } from "@/lib/ai/taskstore";
import { config } from "@/lib/config";
import { ensureRuntime } from "@/lib/jobs";
import type { JobMode } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET /api/jobs/:id/production — the REAL production state for the
 * dashboard: per-task workflow status (from job_tasks), provider/model per
 * task (names only — never credentials), real cost (jobs.cost_usd) and the
 * budget. Returns an honest empty state for jobs that predate Phase 6.
 */
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await ensureRuntime();
    const { id } = await context.params;
    const [job] = await db.select().from(jobs).where(eq(jobs.id, id)).limit(1);
    if (!job) throw new AppError("not_found", `Job ${id} not found. It may have been cleaned up.`, { status: 404 });

    const rows = await listJobTasks(id);
    const workflow = await loadWorkflowCheckpoint(id);
    const titles = new Map(
      buildProductionPlan(id, job.mode as JobMode).map((task) => [task.id, task.title]),
    );

    return NextResponse.json({
      jobId: id,
      mode: job.mode,
      status: job.status,
      costUsd: job.costUsd ?? 0,
      budgetUsd: config.jobMaxCostUsd,
      tasks: rows
        .map((row) => ({
          id: row.id,
          slug: row.slug,
          title: titles.get(row.id) ?? row.slug,
          workerRole: row.workerRole,
          provider: row.provider,
          model: row.model,
          paid: row.paid,
          optional: row.optional,
          status: row.status,
          attempts: row.attempts,
          error: row.error,
          updatedAt: row.updatedAt.toISOString(),
        }))
        .sort((a, b) => a.id.localeCompare(b.id)),
      workflow: workflow
        ? {
            version: workflow.version,
            spentUsd: workflow.spentUsd,
            budgetUsd: workflow.budgetUsd,
            cancelled: workflow.cancelled,
          }
        : null,
      // Honest note for jobs that started before checkpoints existed.
      note: rows.length === 0 ? "No task checkpoints yet (job started before Phase 6 or has not reached a stage change)." : null,
      updatedAt: new Date().toISOString(),
    });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
