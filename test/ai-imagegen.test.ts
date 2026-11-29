import test from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const {
  buildSceneImagePrompt,
  shouldTryImageGeneration,
  looksLikeImage,
  extractImageFromResponse,
  generateSceneImage,
  buildClipForgeRegistry,
  createModelRegistry,
  selectForRequirement,
} = await import("@/lib/ai");

/** Minimal valid PNG (1x1) — passes magic-byte + base64 round-trip. */
function makePngBytes(minBytes: number): Buffer {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const pad = Buffer.alloc(Math.max(0, minBytes - header.length), 7);
  return Buffer.concat([header, pad]);
}

function imageResponse(base64: string, mimeType = "image/png") {
  return {
    candidates: [{ content: { parts: [{ text: "An image." }, { inlineData: { mimeType, data: base64 } }] } }],
  };
}

test("imagegen: buildSceneImagePrompt — trims, appends style + no-text guard", () => {
  const prompt = buildSceneImagePrompt("  A  city  skyline  at dusk ");
  assert.ok(prompt.startsWith("A city skyline at dusk."));
  assert.ok(prompt.includes("documentary still"));
  assert.ok(prompt.includes("No text"));
  assert.equal(buildSceneImagePrompt("   "), "", "empty prompt → empty (caller falls back)");
});

test("imagegen: shouldTryImageGeneration requires BOTH flags + key + prompt", () => {
  const base = { documentaryImageGenEnabled: true, paidGenerationEnabled: true, apiKey: "gk", visualPrompt: "a scene" };
  assert.equal(shouldTryImageGeneration(base), true);
  assert.equal(shouldTryImageGeneration({ ...base, documentaryImageGenEnabled: false }), false, "dedicated flag off → no");
  assert.equal(shouldTryImageGeneration({ ...base, paidGenerationEnabled: false }), false, "paid gate off → no (never silent paid use)");
  assert.equal(shouldTryImageGeneration({ ...base, apiKey: "  " }), false, "no key → no");
  assert.equal(shouldTryImageGeneration({ ...base, visualPrompt: " " }), false, "no prompt → no");
});

test("imagegen: looksLikeImage — PNG/JPEG magic, rejects garbage", () => {
  assert.equal(looksLikeImage(makePngBytes(20)), true);
  assert.equal(looksLikeImage(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), true);
  assert.equal(looksLikeImage(Buffer.from("not an image at all")), false);
  assert.equal(looksLikeImage(Buffer.alloc(4)), false);
});

test("imagegen: extractImageFromResponse finds the image part among text parts", () => {
  const b64 = Buffer.from("fake-image-bytes").toString("base64");
  assert.deepEqual(extractImageFromResponse(imageResponse(b64)), { mimeType: "image/png", base64: b64 });
  assert.equal(extractImageFromResponse({ candidates: [{ content: { parts: [{ text: "no image" }] } }] }), null);
  assert.equal(extractImageFromResponse({}), null);
  // snake_case variant
  const snake = { candidates: [{ content: { parts: [{ inline_data: { mime_type: "image/jpeg", data: b64 } }] } }] };
  assert.equal(extractImageFromResponse(snake)?.mimeType, "image/jpeg");
});

test("imagegen: generateSceneImage writes a verified file (fake fetch)", async () => {
  const outPath = path.join(await fsp.mkdtemp(path.join(os.tmpdir(), "imggen-")), "scene.png");
  const png = makePngBytes(12_000);
  let sawUrl = "";
  let sawKey = "";
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    sawUrl = String(url);
    sawKey = String((init?.headers as Record<string, string>)["x-goog-api-key"]);
    return new Response(JSON.stringify(imageResponse(png.toString("base64"))), { status: 200, headers: { "Content-Type": "application/json" } });
  }) as unknown as typeof fetch;
  const result = await generateSceneImage({
    prompt: "A test scene",
    outPath,
    apiKey: "gk_test",
    baseUrl: "https://api.test.example/v1beta",
    model: "gemini-2.5-flash-image",
    minBytes: 10_000,
    costPerImageUsd: 0.039,
    fetchImpl,
  });
  assert.ok(sawUrl.endsWith("/models/gemini-2.5-flash-image:generateContent"));
  assert.equal(sawKey, "gk_test");
  assert.equal(result.mimeType, "image/png");
  assert.equal(result.bytes, png.length);
  assert.equal(result.provider, "gemini");
  assert.equal(result.costUsd, 0.039);
  const written = await fsp.readFile(outPath);
  assert.equal(written.length, png.length);
  await fsp.rm(path.dirname(outPath), { recursive: true, force: true });
});

test("imagegen: provider 5xx → retryable AppError; 429 → rate_limited", async () => {
  const failing: Record<number, { kind: string; retryable: boolean }> = {};
  for (const status of [500, 429]) {
    const fetchImpl = (async () => new Response("boom", { status })) as unknown as typeof fetch;
    await assert.rejects(
      generateSceneImage({ prompt: "x", outPath: "/tmp/x.png", apiKey: "k", baseUrl: "https://api.test", model: "m", fetchImpl }),
      (error: Error & { kind?: string; retryable?: boolean }) => {
        failing[status] = { kind: error.kind ?? "", retryable: Boolean(error.retryable) };
        return true;
      },
    );
  }
  assert.equal(failing[500].kind, "invalid_ai_output");
  assert.equal(failing[500].retryable, true);
  assert.equal(failing[429].kind, "rate_limited");
  assert.equal(failing[429].retryable, true);
});

test("imagegen: response without an image part → invalid_ai_output (safe fallback trigger)", async () => {
  const fetchImpl = (async () =>
    new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "blocked" }] }, finishReason: "SAFETY" }] }), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    generateSceneImage({ prompt: "x", outPath: "/tmp/x.png", apiKey: "k", baseUrl: "https://api.test", model: "m", fetchImpl }),
    (error: Error & { kind?: string }) => error.kind === "invalid_ai_output" && /finishReason=SAFETY/.test(error.message),
  );
});

test("imagegen: undersized/garbage image bytes rejected as invalid", async () => {
  const smallPng = makePngBytes(50); // valid magic, below minBytes
  const fetchImpl = (async () =>
    new Response(JSON.stringify(imageResponse(smallPng.toString("base64"))), { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    generateSceneImage({ prompt: "x", outPath: "/tmp/x.png", apiKey: "k", baseUrl: "https://api.test", model: "m", minBytes: 10_000, fetchImpl }),
    (error: Error & { kind?: string }) => error.kind === "invalid_ai_output" && /verification/.test(error.message),
  );
});

test("registry: image_generation selection — paid-gated, credential-checked, honest rejections", () => {
  const registry = createModelRegistry(buildClipForgeRegistry());

  const disabled = selectForRequirement(registry, { allOf: ["image_generation"] }, {
    paidGenerationEnabled: false,
    env: { GEMINI_API_KEY: "gk" },
  });
  assert.equal(disabled.eligible.length, 0, "no silent paid use when PAID_GENERATION_ENABLED is off");
  assert.equal(disabled.rejected.find((r) => r.model.id === "gemini-image")?.reason, "paid_disabled");

  const noKey = selectForRequirement(registry, { allOf: ["image_generation"] }, {
    paidGenerationEnabled: true,
    env: {},
  });
  assert.equal(noKey.eligible.length, 0);
  assert.equal(noKey.rejected.find((r) => r.model.id === "gemini-image")?.reason, "missing_credentials");

  const enabled = selectForRequirement(registry, { allOf: ["image_generation"] }, {
    paidGenerationEnabled: true,
    env: { GEMINI_API_KEY: "gk" },
  });
  assert.equal(enabled.eligible.length, 1);
  assert.equal(enabled.eligible[0].provider, "gemini");
  assert.equal(enabled.eligible[0].pricing, "paid");
  assert.equal(enabled.eligible[0].capabilities.includes("image_generation"), true);
});
