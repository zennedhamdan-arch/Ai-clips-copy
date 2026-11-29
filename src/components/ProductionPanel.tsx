"use client";

/**
 * Phase 6 dashboard panel: the REAL production state for a job — per-task
 * workflow status, provider + model per task (names only, never secrets),
 * and real cost against the job budget. Data comes from
 * GET /api/jobs/:id/production (job_tasks rows + jobs.cost_usd).
 */

export type ProductionTask = {
  id: string;
  slug: string;
  title: string;
  workerRole: string;
  provider: string | null;
  model: string | null;
  paid: boolean;
  optional: boolean;
  status: string;
  attempts: number;
  error: string | null;
  updatedAt: string;
};

export type ProductionData = {
  jobId: string;
  mode: string;
  status: string;
  costUsd: number;
  budgetUsd: number | null;
  tasks: ProductionTask[];
  workflow: { version: number; spentUsd: number; budgetUsd: number | null; cancelled: boolean } | null;
  note: string | null;
  updatedAt: string;
};

const TASK_STATUS_STYLES: Record<string, string> = {
  pending: "bg-slate-500/20 text-slate-300 ring-slate-400/30",
  assigned: "bg-sky-500/20 text-sky-300 ring-sky-400/30",
  running: "bg-indigo-500/20 text-indigo-300 ring-indigo-400/30",
  validating: "bg-violet-500/20 text-violet-300 ring-violet-400/30",
  waiting_for_provider: "bg-amber-500/20 text-amber-300 ring-amber-400/30",
  retrying: "bg-amber-500/20 text-amber-200 ring-amber-400/30",
  completed: "bg-emerald-500/20 text-emerald-300 ring-emerald-400/30",
  failed: "bg-red-500/20 text-red-300 ring-red-400/30",
  cancelled: "bg-slate-600/20 text-slate-400 ring-slate-500/30",
};

const STATUS_LABEL: Record<string, string> = {
  waiting_for_provider: "waiting",
};

function usd(value: number): string {
  return `$${value < 0.01 && value > 0 ? value.toFixed(4) : value.toFixed(3)}`;
}

export function ProductionPanel({ production }: { production: ProductionData | null }) {
  if (!production || production.tasks.length === 0) {
    if (production?.note) {
      return (
        <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
          <p className="text-xs font-semibold text-slate-300">Production tasks</p>
          <p className="mt-1 text-[11px] text-slate-500">{production.note}</p>
        </div>
      );
    }
    return null;
  }
  const costText =
    production.budgetUsd !== null
      ? `${usd(production.costUsd)} of ${usd(production.budgetUsd)} budget`
      : production.costUsd > 0
        ? `${usd(production.costUsd)} spent (known AI generation)`
        : "no paid generation yet";

  return (
    <div className="rounded-2xl border border-white/10 bg-white/[0.03] p-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs font-semibold text-slate-300">Production tasks</p>
        <p className="text-[11px] tabular-nums text-slate-400">{costText}</p>
      </div>
      <ul className="mt-2 space-y-1.5">
        {production.tasks.map((task) => (
          <li key={task.id} className="flex items-start justify-between gap-2 rounded-xl bg-black/30 px-3 py-2">
            <div className="min-w-0">
              <p className="truncate text-xs text-slate-200">
                {task.title}
                {task.optional ? <span className="ml-1 text-[10px] text-slate-500">(optional)</span> : null}
              </p>
              <p className="mt-0.5 truncate text-[10px] text-slate-500">
                {task.provider && task.model
                  ? `${task.provider} · ${task.model}${task.paid ? " · paid" : ""}`
                  : task.paid
                    ? "paid provider (unassigned)"
                    : task.workerRole}
                {task.attempts > 1 ? ` · ${task.attempts} attempts` : ""}
              </p>
              {task.error ? <p className="mt-0.5 truncate text-[10px] text-amber-300/80" title={task.error}>{task.error}</p> : null}
            </div>
            <span
              className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold ring-1 ${
                TASK_STATUS_STYLES[task.status] ?? TASK_STATUS_STYLES.pending
              }`}
            >
              {STATUS_LABEL[task.status] ?? task.status}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
