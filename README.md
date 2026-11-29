# ClipForge — AI vertical clip generator

ClipForge turns a long video into captioned 9:16 clips. The existing mobile UI, upload/URL ingest, Groq transcription, AI selection, FFmpeg rendering, retries, progress polling, and downloads run in one long-running Next.js application.

## The three creation modes

The UI has a mode selector with three options:

1. **Video → Shorts** (the original pipeline, unchanged). A movie/show/long video is
   transcribed, analyzed for hook-worthy moments, and rendered into several captioned
   9:16 clips with optional music.
2. **Movie Explainer** (new). A movie or long video is probed and transcribed, then the
   provider router performs *plot-level* understanding (characters, events,
   relationships, cause/effect, plot progression). The AI picks the most interesting
   thread and writes an **original** explainer script — Hook → Setup → What Happened →
   Why It Matters → Payoff — in its own words. Relevant scenes are selected
   deterministically from the story events (AI-suggested ranges are clamped to the
   source and guaranteed to carry each narration line), narrated through the shared
   audio layer, captioned per word, and mixed with optional background music into a
   single finished 9:16 short. The result is commentary-driven, not a clip compiler.
3. **Documentary** (new). A topic (plus optional pasted research material) is researched
   through the same provider router, outlined, and written as an original script. The
   script becomes a scene plan in which **every scene tracks its narration, duration,
   visual prompt, required assets, captions, audio and generation status**. Scenes are
   rendered as real video (animated visual cards generated with FFmpeg from each
   visual prompt), narrated per scene through the shared audio layer, optionally
   scored, and concatenated into one finished 9:16 documentary.

Both new modes reuse the existing infrastructure end to end: the same PostgreSQL
jobs/checkpoints, R2 storage, FFmpeg renderer, transcription, captions, retry routes,
retention cleanup and single-worker queue. Checkpoints are per stage (and per
section/scene for narration), so a retry only repeats failed work — successful
transcripts, story analysis, scripts, scene assets and narration audio are reused.

## Production architecture

```text
Browser ──HTTPS──> Render web service (Next.js UI + API + one in-process worker)
                         ├── PostgreSQL: jobs, progress, transcript, metadata
                         ├── Cloudflare R2: source videos, clips, poster frames
                         ├── Gemini: direct long-transcript analysis (preferred)
                         ├── OpenRouter: analysis fallback
                         ├── Groq: Whisper transcription + smaller analysis fallback
                         ├── NVIDIA NIM: ADDITIONAL OpenAI-compatible analysis provider
                         ├── Shared audio layer (narration TTS + music/SFX):
                         │     Gemini TTS → OpenAI-compatible TTS, music from the
                         │     B2 Music Library → Free To Use, mock providers (test)
                         └── /tmp/clipforge: active-job scratch files only
                                      └── FFmpeg/FFprobe installed in Docker
```

This application must **not** be deployed to Vercel/serverless. FFmpeg jobs can take many minutes and require a stable process, CPU, and temporary disk. Render is configured as a Docker web service. Keep the service at **one instance** in V2 because its queue is in-process; `MAX_CONCURRENT_JOBS=1` is recommended on a small machine.

### Storage lifecycle

* Browser uploads stream directly into one canonical private-R2 key; that exact `sourceObjectKey` is HEAD-verified before the job row is created.
* A worker HEAD-checks and downloads only the persisted `sourceObjectKey` into its job scratch directory immediately before processing; it never reconstructs an upload key.
* Direct public video URLs are acquired through the source-provider layer and saved under the job's canonical R2 `sourceObjectKey`; legacy `PERSIST_URL_SOURCES` configuration remains accepted, but new jobs always keep a durable retry source.
* Each rendered clip and poster is uploaded to R2 immediately, then its local copy is deleted.
* The entire scratch directory and local source are removed in the pipeline `finally` block on success or failure.
* Completed jobs retain their source and outputs until `RETENTION_HOURS` expires. Failed/partial jobs retain their source and database row for safe retry; explicit user deletion still removes their objects. Retention cleanup atomically claims only completed jobs, deletes their R2 objects idempotently, and removes database references only after R2 deletion succeeds.
* Clip playback/download keeps the existing same-origin API URL. The API streams the private R2 object and supports HTTP Range requests.

## Local development

Prerequisites: Node.js 22, PostgreSQL, FFmpeg/FFprobe on `PATH`, and an R2 bucket/token.

```bash
cp .env.example .env
# Fill all required values
npm ci
npm run db:migrate
npm run dev
```

`npm run build` intentionally works without `DATABASE_URL`; database initialization is lazy at runtime. `npm start` first runs all checked-in SQL migrations and only starts Next.js if migration succeeds.

Useful checks:

```bash
npm run typecheck
npm run lint
npm test
npm run build
curl http://localhost:3000/api/health
```

`npm test` runs the dependency-free Node test suite in `test/` (provider ordering,
narration-duration estimates, audio router retry/fallback behavior with fakes,
Free To Use scoring, deterministic scene selection, and the documentary fallbacks).
It needs no database, network, or FFmpeg.

The health endpoint tests PostgreSQL, R2 bucket access, FFmpeg/FFprobe, provider configuration, temporary storage, and queue startup. The UI's FFmpeg self-test remains available.

## Exact Render deployment

### 1. Cloudflare R2

1. Keep/create the bucket **`my-clips-storage`**.
2. In Cloudflare, create an R2 API token scoped to that bucket with **Object Read & Write** permission.
3. Record the Account ID, Access Key ID, and Secret Access Key.
4. The S3 endpoint is normally `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`. Do not use the public `r2.dev` URL. The bucket can remain private.

No R2 CORS rule is required for V2 because browsers communicate with the same-origin API, not R2 directly.

### 1b. Backblaze B2 (Music Library, optional)

1. Create a Backblaze B2 bucket named **`clipforge-music`** in region `ca-east-006`
   (or set `B2_REGION`/`B2_ENDPOINT`/`B2_MUSIC_BUCKET` to your own values). Keep it private.
2. Create an **application key** scoped to that bucket with read and write access.
3. Record the keyID (`B2_KEY_ID`) and applicationKey (`B2_APPLICATION_KEY`).
4. The S3 endpoint for that region is `https://s3.ca-east-006.backblazeb2.com`.
   No CORS rule is needed: the browser only ever calls the same-origin ClipForge API.

### 2. Render PostgreSQL

Create a managed Render PostgreSQL database. Use its **internal** connection URL as `DATABASE_URL` when the app and database are in the same Render region. The included `render.yaml` can create and wire this database automatically.

### 3. Render web service

1. Push this repository/branch to GitHub.
2. Render Dashboard → **New → Blueprint** and select the repository (uses `render.yaml`), or create a **Web Service** with runtime **Docker**.
3. Choose a paid, always-on instance with at least **2 GB RAM** and enough CPU for FFmpeg. Do not configure autoscaling or multiple instances for V2.
4. Add all secret environment variables listed below. Set `FRONTEND_URL` to the final `https://...onrender.com` URL.
5. Deploy. Docker installs FFmpeg, Next.js builds, `npm start` runs migrations, then binds Next.js to `0.0.0.0:$PORT`.
6. Add the B2 variables if you use the Music Library (`B2_ENDPOINT`, `B2_REGION`,
   `B2_KEY_ID`, `B2_APPLICATION_KEY`, `B2_MUSIC_BUCKET`). `render.yaml` ships the
   non-secret values and marks both secrets `sync: false` so they stay in the dashboard.
7. Open `/api/health`; confirm database, R2, FFmpeg, providers, queue and `b2Music` report ready.
8. In the UI, run the FFmpeg self-test, then submit a short real video. Upload one MP3
   at `/music-library` and confirm it appears with a duration.

A Render persistent disk is **not needed**: `/tmp/clipforge` is disposable processing scratch space. Ensure the instance has enough ephemeral disk for one source, extracted audio, and one output clip.

## Environment variables

Required on the Render web service (all are server-only; never prefix them with `NEXT_PUBLIC_`):

| Variable | Value |
|---|---|
| `DATABASE_URL` | Render PostgreSQL internal connection URL |
| `GROQ_API_KEY` | Groq key for Whisper transcription and analysis fallback |
| `GEMINI_API_KEY` | Google AI Studio key for direct Gemini analysis (preferred for long videos) |
| `GEMINI_TEXT_MODEL` | A Gemini model ID currently available to that API account |
| `OPENROUTER_API_KEY` | OpenRouter analysis fallback key (optional) |
| `NVIDIA_API_KEY` / `NVIDIA_TEXT_MODEL` | Additional NVIDIA NIM analysis provider (optional) |
| `R2_ACCOUNT_ID` | Cloudflare account ID |
| `R2_ACCESS_KEY_ID` | R2 token access key ID |
| `R2_SECRET_ACCESS_KEY` | R2 token secret |
| `R2_BUCKET_NAME` | `my-clips-storage` |
| `R2_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `ADMIN_PASSWORD` | Strong password (12+ characters) for the server-only live R2 explorer |
| `FRONTEND_URL` | Public Render application origin, no trailing slash |
| `B2_ENDPOINT` | `https://s3.ca-east-006.backblazeb2.com` (Music Library only) |
| `B2_REGION` | `ca-east-006` (must match the B2 bucket region) |
| `B2_KEY_ID` | B2 application key ID with read/write on the music bucket |
| `B2_APPLICATION_KEY` | B2 application key (server-only, never `NEXT_PUBLIC_`) |
| `B2_MUSIC_BUCKET` | `clipforge-music` |

The five `B2_*` values enable the optional Music Library. When they are missing every
other ClipForge feature keeps working exactly as before; the Music Library simply
reports "not configured".

Recommended production settings:

```env
STORAGE_DIR=/tmp/clipforge
MAX_CONCURRENT_JOBS=1
RETENTION_HOURS=24
MAX_URL_REDIRECTS=5
MAX_MUSIC_UPLOAD_MB=50
MAX_MUSIC_DURATION_MINUTES=30
OUTPUT_SQUARE_SIZE=1080
OUTPUT_LANDSCAPE_WIDTH=1920
OUTPUT_LANDSCAPE_HEIGHT=1080
```

See `.env.example` for every tuning variable. Secrets are only read by server modules and are not returned by `/api/config` or embedded in frontend code.

### AI analysis configuration

The analysis model is separate from Whisper transcription. Direct Google Gemini is preferred, followed by OpenRouter and then Groq. Gemini model availability differs by API account, so `GEMINI_TEXT_MODEL` is required and must be set to a model actually listed for that account; the example below is not assumed valid by the application. A model 404 or OpenRouter credit 402 disables that provider for the rest of the current job and immediately continues fallback.

```env
GEMINI_API_KEY=
GEMINI_TEXT_MODEL=gemini-3.6-flash # verify against your Google account
GROQ_TEXT_MODEL=openai/gpt-oss-20b
OPENROUTER_TEXT_MODEL=google/gemini-2.5-flash
ANALYSIS_PROVIDERS=gemini,openrouter,groq
ANALYSIS_MAX_RETRIES=1
ANALYSIS_MAX_INPUT_TOKENS=4500
ANALYSIS_PROMPT_RESERVE_TOKENS=1000
ANALYSIS_DISCOVERY_OUTPUT_TOKENS=1200
ANALYSIS_SELECTION_OUTPUT_TOKENS=700
ANALYSIS_GROQ_TOTAL_TOKENS=6500
ANALYSIS_GROQ_TOKENS_PER_MINUTE=8000
ANALYSIS_TRANSCRIPT_MAX_CHARS=12000
ANALYSIS_CHUNK_MAX_SECONDS=600
ANALYSIS_CHUNK_OVERLAP_SEC=30
ANALYSIS_GROQ_SAFE_CHARS=14000
ANALYSIS_CHAIN_PASSES=2
ANALYSIS_STORY_OUTPUT_TOKENS=2048
ANALYSIS_SCRIPT_OUTPUT_TOKENS=3200
GROQ_REASONING_EFFORT=low
```

**Structured-output reliability.** Every strict `json_schema` request goes through one shared schema layer (`src/lib/strict-schema.ts`): the schema is normalized recursively (`additionalProperties:false` on every object, every declared property listed in `required`, conceptually-optional fields promoted to nullable `["<t>","null"]` so the model emits `null` instead of inventing values) and the **final** provider schema is validated locally — an invalid schema is never sent to a provider. Provider failures are classified before any retry decision: `SCHEMA_REQUEST_INVALID`, `STRUCTURED_GENERATION_FAILED` (schema accepted but the model's constrained generation failed, e.g. Groq `json_validate_failed`), `EMPTY_RESPONSE` (HTTP 200 with no content — a reasoning model that spent its budget thinking), `TRANSIENT_PROVIDER_ERROR` (429/5xx/timeout, with bounded exponential backoff), `UNSUPPORTED_STRUCTURED_OUTPUT`, `PROVIDER_UNAVAILABLE`. The provider chain is bounded (`ANALYSIS_CHAIN_PASSES`, default 2): pass 1 tries every configured provider exactly once; one additional pass runs only for deterministic schema or transient failures. A story part can therefore never consume unbounded provider calls. Both structured stages gate on FINAL validation inside the router: story parts on the story Zod schema, and the Movie Explainer script on its Zod `ScriptSchema` — a provider response is accepted only when it extracts as JSON AND passes the schema, so malformed/truncated HTTP-200 responses fall through to the next provider instead of failing the stage. The script stage uses `ANALYSIS_SCRIPT_OUTPUT_TOKENS` (default 3200) so five-section scripts with narration are not truncated mid-JSON.

Groq `openai/gpt-oss-*` is a reasoning model: its hidden reasoning tokens are drawn from the same `max_tokens` budget as the JSON answer. Requests therefore send `reasoning_effort` (`GROQ_REASONING_EFFORT`, default `low`) and story analysis uses a larger output budget (`ANALYSIS_STORY_OUTPUT_TOKENS`, default 2048) so the constrained JSON fits — this is what fixes Groq `400 json_validate_failed` with an empty `failed_generation`. Empty responses are logged with `finish_reason` / reasoning-token markers so a reasoning-budget exhaustion is diagnosable from the logs alone.

Timestamped transcript segments are split primarily by a conservative token estimate, with character/time limits as secondary guards and a small duration-aware overlap. The default 4,500-token input ceiling reserves 1,000 tokens for instructions, leaving roughly 3,500 estimated transcript tokens per discovery part. Discovery runs independently on every part; long videos then receive a compact global candidate-ranking pass. Output is capped at 1,200 tokens for discovery and 700 for ranking instead of 4,096.

The backend trims overlong descriptive fields, repairs common JSON wrappers, validates real segment indexes/timestamps, removes overlap, and selects final clips globally. One request per provider/model is allowed at a time; Groq requests are additionally paced against `ANALYSIS_GROQ_TOKENS_PER_MINUTE`. HTTP 429 honors `Retry-After` with exponential backoff and jitter, while OpenRouter 402 and model 404 responses enter a provider cooldown instead of being hammered repeatedly.

Prepared transcript parts, each part's successful candidates/provider attempts, and final selection are persisted in `jobs.analysis_checkpoint`. A retry reuses the saved transcript and successful parts and processes only incomplete parts. Selected clip rows are idempotent render checkpoints: ready R2 outputs are reused, while failed or missing outputs alone are rendered again. Video data is never sent to an analysis model.

### NVIDIA (additional provider)

NVIDIA NIM is an **additional** OpenAI-compatible analysis provider — it is not the
foundation and nothing in the pipelines is built around it. It is used only when
`ANALYSIS_PROVIDERS` lists `nvidia` **and** both `NVIDIA_API_KEY` and
`NVIDIA_TEXT_MODEL` are set. `ANALYSIS_PROVIDERS` sets the **exact fallback
order** — providers are tried in that order (unconfigured providers are
skipped), e.g. `ANALYSIS_PROVIDERS=gemini,groq,openrouter,nvidia` tries Gemini
first, then Groq, then OpenRouter, then NVIDIA.

```env
NVIDIA_API_KEY=
NVIDIA_TEXT_MODEL=meta/llama-3.3-70b-instruct
NVIDIA_BASE_URL=https://integrate.api.nvidia.com/v1
ANALYSIS_PROVIDERS=gemini,openrouter,groq,nvidia
```

## Shared audio layer (narration + music)

The Movie Explainer and Documentary modes share a provider-agnostic audio layer
(`src/lib/audio/`):

* **Narration (TTS).** `AUDIO_TTS_PROVIDERS` orders the narration providers
  (default `gemini,openai`; e.g. `gemini,fish` to make Fish the fallback). Gemini TTS
  reuses `GEMINI_API_KEY`/`GEMINI_BASE_URL` (`TTS_GEMINI_MODEL`, `TTS_GEMINI_VOICE`);
  OpenAI-compatible TTS uses the documented `POST {OPENAI_TTS_BASE_URL}/audio/speech`
  endpoint with `OPENAI_API_KEY`, `OPENAI_TTS_MODEL`, `OPENAI_TTS_VOICE`; Fish Audio TTS
  uses the documented `POST {FISH_TTS_BASE_URL}/v1/tts` endpoint with `FISH_API_KEY`
  (model chosen by the `model` header, default `s2.1-pro-free`) and returns raw audio
  bytes that are container-checked (content-type + magic bytes) before the existing
  ffprobe verification. Each provider gets up to 2 attempts with bounded exponential
  backoff for transient failures (429/5xx/network/malformed output); non-transient
  failures skip to the next provider. Every generated file is ffprobe-verified before
  use. If every provider fails the job fails at the `narration` stage and a retry
  resumes exactly there.
* **Music/SFX.** `AUDIO_MUSIC_PROVIDERS` orders the music providers
  (default `b2,freetouse`). `b2` reuses the existing Backblaze B2 Music Library
  (AI metadata selection, then deterministic fallback); `freetouse` uses the public
  **Free To Use** music API (`FREETOUSE_BASE_URL`, no API key required) — it searches
  non-premium tracks matching the job topic, downloads `files.mp3` with a size cap,
  and ffprobe-verifies it. **Music is optional**: when no provider can supply a track
  the job still renders, without music, instead of failing.
* **Mock providers.** With `AUDIO_MOCK=1` and `mock` in the provider lists, offline
  deterministic providers (sine-tone narration, fixed-tone music) are enabled for
  local end-to-end testing without any API keys.

| Variable | Purpose |
|---|---|
| `AUDIO_TTS_PROVIDERS` | Narration provider order (`gemini,openai[,mock]`) |
| `AUDIO_MUSIC_PROVIDERS` | Music provider order (`b2,freetouse[,mock]`) |
| `AUDIO_MOCK` | `1` enables the offline mock providers (testing only) |
| `TTS_GEMINI_MODEL` / `TTS_GEMINI_VOICE` | Gemini TTS model/voice |
| `OPENAI_API_KEY` / `OPENAI_TTS_BASE_URL` / `OPENAI_TTS_MODEL` / `OPENAI_TTS_VOICE` | OpenAI-compatible TTS |
| `FISH_API_KEY` / `FISH_TTS_BASE_URL` / `FISH_TTS_MODEL` / `FISH_TTS_VOICE` | Fish Audio TTS (model sent via the `model` header; default model `s2.1-pro-free`) |
| `FREETOUSE_BASE_URL` | Free To Use music API base (default `https://api.freetouse.com/v3`) |
| `AUDIO_REQUEST_TIMEOUT_SEC` | Per-provider audio request timeout (default 180) |
| `MOVIE_TARGET_SEC` | Default Movie Explainer target length (default 90) |
| `DOC_TARGET_SEC` | Default Documentary target length (default 120) |
| `PAID_GENERATION_ENABLED` | `1` to allow paid AI providers/models (image/video generation). Default `0` — free-first policy, never a silent free→paid switch |
| `DOCUMENTARY_IMAGE_GEN_ENABLED` | `1` to generate **real** documentary scene images from each scene's `visualPrompt` (Gemini image model). Default `0`. Requires `PAID_GENERATION_ENABLED=1` + `GEMINI_API_KEY`. On any failure it falls back to the procedural FFmpeg scene cards — never blocks the production |
| `GEMINI_IMAGE_MODEL` | Gemini image model used for scene visuals (default `gemini-2.5-flash-image`) |
| `IMAGE_COST_PER_IMAGE_USD` | Per-image cost used for accounting (default `0.039`; verify against current provider pricing) |
| `IMAGE_REQUEST_TIMEOUT_SEC` | Timeout for a single image-generation request (default `180`) |
| `DOCUMENTARY_VIDEO_GEN_ENABLED` | `1` to generate **real documentary scene videos** from each scene's `visualPrompt` (Gemini Omni Flash, async submit→poll→retrieve). Default `0`. Requires `PAID_GENERATION_ENABLED=1` + `GEMINI_API_KEY`. Falls back to generated images, then procedural cards — never blocks the production |
| `GEMINI_VIDEO_MODEL` | Video model (default `gemini-omni-1.2-flash`) |
| `VIDEO_GEN_MAX_WAIT_SEC` | Hard polling budget for ONE video (default `300`) |
| `VIDEO_GEN_JOB_MAX_WAIT_SEC` | Total video-generation waiting budget per job (default `1800`) |
| `VIDEO_GEN_POLL_INTERVAL_SEC` | Status poll interval (default `5`) |
| `VIDEO_GEN_FOREGROUND_TIMEOUT_SEC` | Bounded foreground fallback timeout (default `600`) |
| `VIDEO_MIN_BYTES` | Minimum size for a generated video (default `100000`) |
| `VIDEO_COST_PER_SECOND_USD` | Per-second cost for accounting (default `0.07`, the verified 720p rate) |
| `JOB_MAX_COST_USD` | Hard per-job cost cap in USD for KNOWN AI generation (video+image). Empty = no cap. Paid generation that would exceed it is skipped (fallback assets + warn event). Persisted in `jobs.cost_usd`, survives resume |

## Narration speed and caption styles

Two per-job rendering options (added to the Web UI forms and the API):

* **Narration speed** (`narrationRate`, 0.5×–2.0×, default 1×) — Movie Explainer and
  Documentary narrations are rendered at normal pace by the TTS provider, then sped up
  or slowed down with FFmpeg's `atempo` filter (pitch preserved) while transcoding to
  MP3. The scene timing and duration sanity-check use the final (rate-adjusted) length.
* **Caption style** (`captionStyle`) — presets for the burned-in karaoke captions:
  `default` (current look: cyan word highlight, bottom), `large` (bigger captions,
  bottom), `center` (middle of frame), `clean` (no highlight, smaller, bottom).

## AI production foundation (capability registry + worker contracts)

ClipForge is evolving from "one big pipeline" into an AI production studio: a
central **AI Director** coordinates **specialist workers** (research,
fact-check, scriptwriting, visual direction, image generation, video
generation, voice, music, quality control, editing), and every model is
picked by **capability**, not by hardcoding.

Phase 1 (this codebase) adds the foundation in `src/lib/ai/` — the existing
provider routers (`analyze.ts` text/structured JSON with the `ANALYSIS_PROVIDERS`
order, and the shared audio layer for TTS/music) remain the execution layer and
are untouched:

* **Capability registry** (`src/lib/ai/registry.ts`) — a central table of
  providers/models with *declared* capabilities (`text_generation`,
  `structured_output`, `research`, `vision`, `image_generation`,
  `text_to_video`, `text_to_speech`, `music_selection`, …). Selection is
  capability-aware and free-first:
  - a text-only model can never be selected for image generation, and a
    fallback is only ever another provider with the same capability;
  - missing credentials are reported by env-var name, never guessed;
  - models priced `paid` are only eligible when `PAID_GENERATION_ENABLED=1`
    (no silent free→paid switch); "free" is only ever claimed for verified
    free API access;
  - provider order (priority) is preserved — the registry never re-sorts.
* **Specialist worker contracts** (`src/lib/ai/contracts.ts`) — typed
  input/output contracts for every specialist, a role→capability requirement
  map (`WORKER_CAPABILITIES`), capability-aware worker→provider assignment
  (`selectWorkerProvider`), and the production task model (task states
  `pending → assigned → running → validating → completed`, plus
  `failed / retrying / cancelled / waiting_for_provider`, attempts, cost
  fields, and idempotency keys) that the Phase-2 Director/workflow engine
  will execute.

### Phase 2 — AI Director + workflow engine + checkpoints

* **AI Director** (`src/lib/ai/director.ts`) — understands the job mode,
  builds its production plan (`src/lib/ai/plan.ts`: stable task slugs + real
  dependencies per mode; optional tasks like music/fact-check/images never
  block), and assigns providers/models **by capability** through the
  registry. Unassignable capabilities are reported with an honest reason
  (`paid_generation_disabled | missing_credentials | provider_order |
  no_provider_registered`) — never a fake worker.
* **Workflow engine** (`src/lib/ai/workflow.ts`) — a pure (no I/O) task-graph
  executor: dependency gating, bounded idempotent retries,
  `waiting_for_provider` parking with **iteration-capped polling** (it never
  blocks on a long-running provider), `snapshot()`/`restore()` checkpoints,
  and a **budget hard-stop**: once spent cost reaches the job budget, PAID
  tasks are cancelled (cascading to unreachable dependents) while free work
  continues.
* **Checkpoints** — `job_workflow` stores the exact engine snapshot per job
  and `job_tasks` stores per-task rows (migration `drizzle/0010_job_tasks.sql`,
  additive + idempotent). Resume after a crash reuses the same task ids, so
  completed work is never re-run. The single-worker in-process queue is
  preserved — the engine is pure and the store is a thin adapter.

### Phase 3 — real documentary image generation

Documentary scene visuals can now be **real AI-generated images** from each
scene's `visualPrompt` instead of only the procedural FFmpeg gradient cards:

* **Provider** — Gemini native image model (default
  `gemini-2.5-flash-image`, env `GEMINI_IMAGE_MODEL`) via the verified
  `POST /v1beta/models/{model}:generateContent` endpoint with
  `responseModalities: ["TEXT","IMAGE"]` — the same base URL and
  `GEMINI_API_KEY` the app already uses. The model is registered in the
  capability registry as `image_generation`, priced **paid** (no free tier on
  the current pricing table), so it is selected only when
  `PAID_GENERATION_ENABLED=1`.
* **Feature flag** — `DOCUMENTARY_IMAGE_GEN_ENABLED=1` (default `0`) is
  required in addition to the paid gate. Both off ⇒ procedural cards, as
  before — zero behavior change by default.
* **Safety** — every generated image is verified (PNG/JPEG magic bytes,
  minimum size) before being turned into the scene-card video
  (`stillToSceneCard`, same H.264 9:16 contract as the procedural cards) and
  verified in R2 exactly like procedural cards. **Any failure falls back to
  the procedural card** with a `warn` job event — image generation never
  sinks a production. `jobs.scenes` records `assetSource: "generated" |
  "procedural"` per scene (JSONB — no migration).
* **Cost** — each generated image is accounted at
  `IMAGE_COST_PER_IMAGE_USD` (verify against current provider pricing) and
  logged per scene.

### Phase 4 — provider-independent async video generation

Documentary scenes can now use **real generated video** as the top asset
source (video → image → procedural card). The engine is **provider-agnostic**
(`src/lib/ai/video.ts`): every provider implements `VideoGenProvider`
(`submit` → short non-blocking call that returns a provider task id, and
`poll` → short status GET), and `generateVideo` orchestrates
**submit → poll → retrieve** with a hard per-video wait budget
(`VIDEO_GEN_MAX_WAIT_SEC`) and a per-job total
(`VIDEO_GEN_JOB_MAX_WAIT_SEC`). No long-blocking HTTP call is ever made, and
the output is verified (MP4 `ftyp` magic + minimum size) and probed before
use.

* **Verified provider** — Gemini Omni Flash (`gemini-omni-1.2-flash`) via the
  GA Interactions API: `POST /v1beta/interactions` with `background: true`
  returns an interaction id immediately; `GET /v1beta/interactions/{id}`
  transitions `in_progress → completed/failed`; the completed response carries
  the video as base64 (`data`) or a hosted `uri` (downloaded, polled to
  `ACTIVE` when needed). If a model rejects background mode (400), submit
  falls back to a single bounded foreground call. Same `GEMINI_API_KEY`.
* **Cost control** — the model is registered as `paid` ($0.07/s at 720p, no
  free tier) and is selected only when `PAID_GENERATION_ENABLED=1`;
  `DOCUMENTARY_VIDEO_GEN_ENABLED` is a second, default-off gate. Each clip is
  accounted at `VIDEO_COST_PER_SECOND_USD × clip seconds` and logged.
* **Model choice** — Veo 3.1 preview is deprecated (shutdown 2026-10-22) and
  is deliberately **not** used; Omni Flash is the current GA clip model.
* **Fallback** — any failure, or an exhausted job wait budget, drops to
  Phase-3 images, then procedural cards, each with a `warn` job event. The
  single-worker in-process queue is preserved (polling is a bounded job-side
  loop, not a new worker or an unbounded queue).

### Phase 5 — per-job cost control + R2 asset accounting

* **Per-job cost cap** — `JOB_MAX_COST_USD` (empty = no cap) is a hard
  ceiling on the job's **known** AI generation spend. Before each paid
  generation (video or image), the planned cost is checked against
  `spent + planned ≤ cap`; if it no longer fits, that paid op is skipped for
  the rest of the job and the scene uses fallback assets (a `warn` event is
  logged). `src/lib/ai/budget.ts` is the pure decision logic.
* **Real cost tracking** — spend is persisted on the job (`jobs.cost_usd`,
  migration `drizzle/0011_job_cost.sql`, additive) so it survives resume and
  is the value the dashboard shows. Only **known** costs count (generated
  video = seconds × rate, generated image = per-image rate); providers
  without per-use pricing are never guessed, so the number is a floor, not
  an invoice.
* **R2 asset accounting** — at finalize the job logs a real summary: how
  many scene visuals came from video / image / procedural, where every asset
  lives under `jobs/{jobId}/`, the final object key, and the total cost
  (`describeBudget`). Generated assets are always uploaded to and verified
  in R2 (never /tmp-only), and `jobs.scenes` records each scene's
  `assetSource`.

### Phase 6 — dashboard with real workflow state (no fake %)

* **Real progress** — every pipeline stage change (`setStage`, the single
  funnel of all three pipelines) now persists a production checkpoint
  (`src/lib/ai/production-checkpoint.ts` → `job_tasks` + `job_workflow`):
  each plan task is derived from the REAL pipeline state — past stages
  `completed`, the current stage's tasks `running`, future tasks `pending`,
  failed jobs show the failed stage with the error. Optional work the
  pipeline never does is reported honestly (`cancelled` + reason: e.g.
  documentary fact-check `not_run_in_this_deployment`, images
  `procedural_fallback`, music `no_music_selected`) — never faked as
  completed.
* **`GET /api/jobs/:id/production`** — per-task rows (slug, title,
  worker role, **provider + model names**, paid flag, status, attempts,
  error) + real cost (`jobs.cost_usd`) + budget. **No secrets**: rows
  contain provider/model names only, never credentials. Jobs that predate
  Phase 6 get an honest empty state.
* **UI** — the active-job view shows a "Production tasks" panel
  (`src/components/ProductionPanel.tsx`) with a status chip per task,
  provider/model line, paid marker, errors, and the real cost-vs-budget
  header. It refreshes with the job polling.

## External API (API keys)

Connect your other projects to ClipForge with a key-authenticated REST surface.
Keys are created/revoked in the admin UI (`/admin/api-keys`, behind
`ADMIN_PASSWORD`) and stored **only as a SHA-256 hash** — the full key is shown
exactly once at creation and can never be recovered or logged.

### Create a key

1. Open `/admin/api-keys` and sign in with `ADMIN_PASSWORD`.
2. Give the key a name and click **Create key**.
3. Copy the key (`ck_…`) immediately — it is not shown again.

### Endpoints

All endpoints require `Authorization: Bearer ck_…`. Job creation is the same code
path as the Web UI (identical validation, modes, and options).

| Method & path | Purpose |
|---|---|
| `GET /api/v1/health` | Verify the key works (returns key name/prefix) |
| `POST /api/v1/jobs` | Create a job (clips / movie_explainer / documentary) |
| `GET /api/v1/jobs?limit=20` | List recent jobs (newest first) |
| `GET /api/v1/jobs/{id}` | Job status, progress, and result clips |

### Examples

```bash
BASE="https://your-clipforge-service.onrender.com"
KEY="ck_your_api_key"

# 1) Narrated movie explainer from a public video URL
curl -sS "$BASE/api/v1/jobs" \
  -H "Authorization: Bearer $KEY" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/talk.mp4","mode":"movie_explainer","targetSec":90,"narrationRate":1.0,"captionStyle":"default","outputFormat":"9:16"}'
# → { "jobId": "job_…", "status": "queued" }

# 2) Poll until done
curl -sS "$BASE/api/v1/jobs/job_…" -H "Authorization: Bearer $KEY"
# → { "job": { "status":"completed", "progress":100, "clips":[ … "playbackUrl", "downloadUrl" … ] } }

# 3) Download the finished clip
#    (clip URLs are relative unless FRONTEND_URL is set, then absolute)
curl -sS "$BASE/api/clips/{clipId}/file?download=1" -o clip.mp4

# 4) Documentary from a topic (no video source)
curl -sS "$BASE/api/v1/jobs" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d '{"mode":"documentary","topic":"The history of paper money","targetSec":120}'
```

Notes:

* `clips` mode takes a public video `url` (direct MP4/MOV/MKV/WEBM, Dropbox, or
  Google Drive link) and returns up to `requestedClips` short clips.
* `movie_explainer` returns one narrated explainer; `documentary` takes `topic`
  (+ optional `topicText`) instead of `url`.
* Result clips are downloadable via `GET /api/clips/{id}/file` (Range supported);
  `mapClip` exposes `playbackUrl` and `downloadUrl` on each clip.
* Revoke a key in `/admin/api-keys` to cut access instantly. Jobs and retention
  follow the normal lifecycle.

## Database migrations

SQL migrations live in `drizzle/`. `scripts/migrate.mjs` uses `DATABASE_URL` and records applied filenames in `clipforge_migrations`. Migrations are transactional and idempotent, so every Render start can safely run:

```bash
npm run db:migrate
```

For schema development, set `DATABASE_URL` locally and run `npm run db:generate`. There are no hardcoded PostgreSQL hosts, users, passwords, or database names in application/Drizzle configuration.

## Job reliability and errors

Job state and events are persisted in PostgreSQL. At startup, queued jobs are restored. Interrupted URL jobs are downloaded again, and interrupted uploads restart from their durable R2 source. Every pipeline exit cleans scratch files. Failed provider, R2, PostgreSQL, disk, and FFmpeg operations produce explicit job/health diagnostics rather than silent failures.

The V2 queue is intentionally in the web process. Render must remain a single long-running instance. A future multi-instance deployment should move queue claiming to PostgreSQL or a dedicated queue/worker service.

## Modular URL and media flow

1. The API parses the URL, permits only HTTP/HTTPS without embedded credentials, resolves DNS, and rejects loopback, private, link-local, reserved, and internal hostnames.
2. The `VideoSourceAdapter` registry detects direct media, public Dropbox shares, and public Google Drive file shares. Known social/webpage providers are rejected with provider-specific guidance; webpage HTML is never passed to FFmpeg.
3. Dropbox and Drive adapters resolve only their authorized public file-link forms. The resulting download URL and every manual redirect receive the same DNS/IP SSRF validation.
4. Content type and size are checked before streaming. A transform enforces `MAX_URL_SIZE_MB` even without Content-Length, and an abort timer enforces `URL_DOWNLOAD_TIMEOUT_SEC`.
5. Every adapter returns one normalized local file to the shared probe → transcription → analysis → validation → render pipeline.
6. The pipeline `finally` block removes the entire job scratch directory after success or failure. Only configured retained sources and final clips/posters remain in R2.

New authorized source adapters can be added to `src/lib/video-source.ts` without changing downstream processing.

## Output formats and optional music

Output format is selected before job creation and persisted on the job. Vertical and square outputs use aspect-preserving center crop; landscape uses aspect-preserving fit and padding, so video is never stretched. Dimensions are configurable with `TARGET_WIDTH`, `TARGET_HEIGHT`, `OUTPUT_SQUARE_SIZE`, `OUTPUT_LANDSCAPE_WIDTH`, and `OUTPUT_LANDSCAPE_HEIGHT`.

## Post-render music and live R2 administration

- Every ready clip can add, change, or remove a Media Library music track without rerunning ingestion, transcription, AI analysis, selection, or the original render.
- Mixing downloads the exact retained rendered clip and exact audio asset to `/tmp/clipforge`, validates both with FFprobe, loops/trims/fades the track, copies the video stream, uploads a unique MP4 key, and only then switches the database reference. Removal restores the retained no-music object.
- **Apply music to all** processes each existing ready clip individually at the default 12% level.
- `/admin/storage` is a live R2 inventory and exact-key database reconciliation view. Set `ADMIN_PASSWORD` (12+ characters) to enable its HttpOnly-cookie login. Orphans are diagnostic only; deletion is always confirmed, with stronger confirmation for referenced objects.

## Music Library (Backblaze B2)

ClipForge now has a **separate permanent Music Library** stored in Backblaze B2. It is
completely independent from the Cloudflare R2 bucket that owns videos, sources, clips,
posters and jobs.

- **Storage layout:** `music/{musicId}/{filename}` inside `B2_MUSIC_BUCKET`.
- **R2 is unchanged.** Existing R2 credentials, buckets, retention cleanup,
  `sourceObjectKey` retry/resume logic and the live R2 explorer behave exactly as
  before. R2 deletes refuse any `music/...` key, so cleanup can never remove B2 music.
- **Credentials** (`B2_KEY_ID`, `B2_APPLICATION_KEY`) are read only by the server-side
  client in `src/lib/b2.ts`; nothing is sent to the browser. Preview and playback go
  through the same-origin route `/api/music/library/{id}/file`.

### Using it

1. Open **/music-library** and select one or more MP3/WAV/M4A/AAC/OGG files. Files are
   uploaded with bounded concurrency (`MUSIC_UPLOAD_CONCURRENCY`, default 2) and stream
   straight to B2, so several files are never buffered in memory at once.
2. After each upload the server runs FFprobe on the stored object to capture duration,
   codec, container format, sample rate, channels and bitrate, then marks the track
   `ready`.
3. Search/filter by name, mood, energy, genre or tag; preview inline; edit metadata; or
   delete a track. The library listing and the B2 storage listing are both paginated and
   never load the whole library into memory.
4. Add optional `mood`, `energy`, `genre` and `tags` — they drive AI selection.

### AI music selection

- The AI receives **track metadata only** (name, mood, energy, genre, tags, duration)
  plus the clip's title/hook/reason/score. No audio, object key or URL is ever sent.
- If the AI call fails or returns an unusable id, selection falls back to deterministic
  metadata matching (mood → genre → energy → tags, with a stable tie-break).
- If nothing in the library matches, the clip is left exactly as it was: rendered
  normally, **without** music.

### Adding music to an existing clip

`POST /api/clips/{id}/music` (or the "Add background music" control on a ready clip)
accepts:

| Body | Meaning |
|---|---|
| `{ "trackId": "music_…" }` | B2 Music Library track |
| `{ "assetId": "asset_…" }` | legacy R2 Media Library asset (unchanged behaviour) |
| `{ "auto": true }` | AI selection with deterministic fallback |
| `{ "volume": 0.12 }` | music volume (5–50%, default 12%) |

It **never** reruns transcription, AI analysis, clip selection or source processing.
The retained rendered clip plus the selected music are mixed in `/tmp/clipforge`, the
music is looped/trimmed to the clip duration with short fade-in/fade-out and ducked
under speech, and the video stream is copied. The mixed MP4 is uploaded to R2 under a
new key and only then does the database switch to it — the original clip stays live and
downloadable until the new version is verified in R2. Temporary files are always
removed.

### Failure isolation

Music is strictly optional. A missing bucket, bad B2 credentials or a failed mix can
only affect the music request itself: the clip keeps its previous (or original) object
key, `musicStatus` records the failure, and the normal video pipeline is untouched.

### Verifying B2

Sign in to `/admin/storage` (its Music storage section shows the B2 bucket, object
count, total size, and a paginated list of object keys with size and last modified), or
call the admin-only round trip:

```bash
curl -u anyuser:$ADMIN_PASSWORD -X POST https://<service>/api/admin/login
curl -b cookies.txt https://<service>/api/admin/music/verify
```

It uploads a tiny throwaway object, verifies it with HEAD, downloads and compares it,
lists the `music/` prefix, deletes it and confirms it is gone.

## Persistent Media Library

The `/media-library` page stores reusable background music and sound effects in the existing private R2 bucket. Each asset gets a permanent database record with its display name, original filename/type, size, tags, object key, and optional duration/analysis metadata. Upload requests only stream bytes to R2 and save the database record; they do not download the object again or run blocking FFprobe/FFmpeg work. Duration and analysis may therefore be unknown, while clip jobs reuse the available tags/metadata and store only asset IDs through `job_media_assets`.

Clip creation supports no added audio, manual music selection, or metadata-only auto-match against the AI-selected clip title/hook/reason. Auto-match may use a chosen candidate pool or the full music library. Selected sound effects rotate across clips. The worker downloads only assets actually chosen for rendered clips into the active job scratch directory and removes them in the existing pipeline cleanup.

Rendering starts music near saved energy peaks when feasible, loops/trims and fades it, ducks it under speech with sidechain compression, mixes optional effects, and applies a limiter. If added-audio mixing is unsupported by the host FFmpeg build, that clip is retried without added audio; jobs with no selected media use the unchanged rendering path. Library assets remain in R2 until explicitly deleted, and deletion is blocked while an active job references the asset.
