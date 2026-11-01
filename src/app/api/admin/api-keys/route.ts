import { NextResponse } from "next/server";
import { AppError, toErrorPayload } from "@/lib/errors";
import { requireAdmin } from "@/lib/admin-auth";
import { createApiKey, listApiKeys } from "@/lib/api-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Admin: list API keys (metadata only — never the key material). */
export async function GET(request: Request) {
  try {
    requireAdmin(request);
    const keys = await listApiKeys();
    return NextResponse.json({ keys });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}

/**
 * Admin: create an API key. The full key is returned ONCE in the response —
 * only its hash is stored, so it cannot be retrieved later.
 */
export async function POST(request: Request) {
  try {
    requireAdmin(request);
    const body = (await request.json().catch(() => ({}))) as { name?: string };
    const created = await createApiKey(typeof body.name === "string" ? body.name : "");
    return NextResponse.json({ key: created }, { status: 201 });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind, detail: payload.detail },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
