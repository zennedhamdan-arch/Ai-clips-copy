import { NextResponse } from "next/server";
import { AppError, toErrorPayload } from "@/lib/errors";
import { ensureRuntime, listJobs } from "@/lib/jobs";
import { createJobFromBody, type CreateJobRequestBody } from "@/lib/job-create";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET() {
  await ensureRuntime();
  const jobs = await listJobs(12);
  return NextResponse.json({ jobs });
}

/**
 * Create a job:
 *   - mode "documentary"      → from an idea/topic (no video source)
 *   - mode "movie_explainer"  → from a direct media URL
 *   - mode "clips" (default)  → the original Video -> Shorts URL flow
 *
 * The external API (/api/v1/jobs) uses the same createJobFromBody helper.
 */
export async function POST(request: Request) {
  try {
    await ensureRuntime();
    const body = (await request.json().catch(() => ({}))) as CreateJobRequestBody;
    const jobId = await createJobFromBody(body);
    return NextResponse.json({ jobId }, { status: 202 });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind, detail: payload.detail },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
