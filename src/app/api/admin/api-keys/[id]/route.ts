import { NextResponse } from "next/server";
import { AppError, toErrorPayload } from "@/lib/errors";
import { requireAdmin } from "@/lib/admin-auth";
import { disableApiKey } from "@/lib/api-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Admin: revoke (disable) an API key. Revocation takes effect immediately. */
export async function DELETE(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    requireAdmin(_request);
    const { id } = await context.params;
    const found = await disableApiKey(id);
    if (!found) throw new AppError("not_found", "API key not found.", { status: 404 });
    return NextResponse.json({ deleted: true });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
