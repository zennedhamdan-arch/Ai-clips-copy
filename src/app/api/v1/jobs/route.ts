import { NextResponse } from "next/server";
import { AppError, toErrorPayload } from "@/lib/errors";
import { authenticateApiKey } from "@/lib/api-keys";
import { createJobFromBody, type CreateJobRequestBody } from "@/lib/job-create";
import { ensureRuntime, listJobs } from "@/lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * External API — create a job (key authenticated).
 *
 * Body (all optional except what the mode needs):
 *   { "url": "https://…/movie.mp4", "mode": "movie_explainer", "targetSec": 90,
 *     "narrationRate": 1.0, "captionStyle": "default", "outputFormat": "9:16",
 *     "subtitlesEnabled": true, "language": "en" }
 *   - mode "clips" (default)        → best clips from the source video
 *   - mode "movie_explainer"        → narrated 9:16 explainer from the video
 *   - mode "documentary"            → use { "topic": "…" } instead of "url"
 */
export async function POST(request: Request) {
  try {
    await authenticateApiKey(request);
    await ensureRuntime();
    const body = (await request.json().catch(() => ({}))) as CreateJobRequestBody;
    const jobId = await createJobFromBody(body);
    return NextResponse.json({ jobId, status: "queued" }, { status: 202 });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind, detail: payload.detail },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}

/** External API — list recent jobs (newest first). */
export async function GET(request: Request) {
  try {
    await authenticateApiKey(request);
    await ensureRuntime();
    const url = new URL(request.url);
    const rawLimit = Number(url.searchParams.get("limit") ?? "20");
    const limit = Number.isFinite(rawLimit) ? Math.min(100, Math.max(1, Math.round(rawLimit))) : 20;
    const jobs = await listJobs(limit);
    return NextResponse.json({ jobs });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
