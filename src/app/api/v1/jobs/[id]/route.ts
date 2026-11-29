import { NextResponse } from "next/server";
import { config } from "@/lib/config";
import { AppError, toErrorPayload } from "@/lib/errors";
import { authenticateApiKey } from "@/lib/api-keys";
import { ensureRuntime, getJob } from "@/lib/jobs";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * External API — job status + results (key authenticated).
 *
 * The response's clips[].playbackUrl / downloadUrl are relative to the app
 * base URL (e.g. https://your-app.onrender.com) and are stable while the job
 * is retained.
 */
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    await authenticateApiKey(request);
    await ensureRuntime();
    const { id } = await context.params;
    const job = await getJob(id);
    if (!job) throw new AppError("not_found", `Job ${id} not found. It may have been cleaned up.`, { status: 404 });
    // External consumers need absolute URLs. When FRONTEND_URL is configured,
    // upgrade the relative clip URLs to absolute ones.
    const base = config.frontendUrl.replace(/\/$/, "");
    if (base) {
      job.clips = job.clips.map((clip) => ({
        ...clip,
        playbackUrl: clip.playbackUrl ? `${base}${clip.playbackUrl}` : null,
        downloadUrl: clip.downloadUrl ? `${base}${clip.downloadUrl}` : null,
      }));
    }
    return NextResponse.json({ job });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
