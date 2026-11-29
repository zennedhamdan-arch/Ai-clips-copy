import { NextResponse } from "next/server";
import { AppError, toErrorPayload } from "@/lib/errors";
import { authenticateApiKey } from "@/lib/api-keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * External API health check. Requires a valid API key, so it doubles as the
 * "is my key working?" endpoint for integrations.
 */
export async function GET(request: Request) {
  try {
    const key = await authenticateApiKey(request);
    return NextResponse.json({
      ok: true,
      service: "clipforge",
      time: new Date().toISOString(),
      key: { id: key.id, name: key.name, prefix: key.keyPrefix },
    });
  } catch (error) {
    const payload = toErrorPayload(error);
    return NextResponse.json(
      { error: payload.message, kind: payload.kind },
      { status: error instanceof AppError ? error.status : 500 },
    );
  }
}
