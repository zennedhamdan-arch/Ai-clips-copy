import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Regression: the cleanup scheduler used to delete EVERY job work dir (its
// "expired" check compared the dir mtime against "now", which is always true),
// racing live pipelines — the production narration-raw-0.wav ENOENT. Cleanup
// must never remove a dir whose job still has a database row, and only purge
// orphaned dirs once they leave the retention window.
//
// Point storage at a temp root BEFORE any @/lib module evaluates config.
const storageRoot = mkdtempSync(path.join(tmpdir(), "clipforge-cleanup-"));
process.env.STORAGE_DIR = storageRoot;

const { purgeExpiredJobs, PENDING_MARKER, jobRoot } = await import("@/lib/storage");
const { buildPurgePolicy } = await import("@/lib/jobs");

test.after(() => {
  rmSync(storageRoot, { recursive: true, force: true });
});

// purgeExpiredJobs sweeps the whole jobs root, so give each test a clean one.
test.beforeEach(() => {
  rmSync(path.join(storageRoot, "jobs"), { recursive: true, force: true });
});

const HOURS = 1000 * 60 * 60;
const oldTime = new Date(Date.now() - 48 * HOURS);

function makeJobDir(name: string, ageMs = 0): string {
  const dir = jobRoot(name);
  mkdirSync(dir, { recursive: true });
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs);
    utimesSync(dir, t, t);
  }
  return dir;
}

test("E: purge protects every dir with a live job row, even under an always-true expiry predicate", async () => {
  const active = makeJobDir("job_active", 48 * HOURS); // stale mtime, but the job is live
  const pending = makeJobDir(PENDING_MARKER, 48 * HOURS);
  const orphan = makeJobDir("job_gone", 48 * HOURS); // no DB row → orphan
  const retentionCutoff = new Date(Date.now() - 24 * HOURS);
  const policy = buildPurgePolicy(retentionCutoff, new Set(["job_active"]));

  // Worst case: feed the policy together with an always-true predicate —
  // protection alone must keep live dirs alive (this is what deleted them
  // before the fix).
  const removed = await purgeExpiredJobs(() => true, policy.isProtected);

  assert.ok(existsSync(active), "active job dir survives cleanup");
  assert.ok(existsSync(pending), "pending-upload dir survives cleanup");
  assert.ok(!existsSync(orphan), "orphan dir is removed");
  assert.deepEqual(removed, ["job_gone"]);
});

test("E: with the real policy, a fresh live dir and a fresh orphan both survive", async () => {
  const liveDir = makeJobDir("job_running"); // fresh mtime, row exists
  const freshOrphan = makeJobDir("job_crashed"); // fresh mtime, no row
  const retentionCutoff = new Date(Date.now() - 24 * HOURS);
  const policy = buildPurgePolicy(retentionCutoff, new Set(["job_running"]));

  const removed = await purgeExpiredJobs(policy.isExpired, policy.isProtected);

  assert.equal(removed.length, 0, `nothing removable yet: ${removed}`);
  assert.ok(existsSync(liveDir));
  assert.ok(existsSync(freshOrphan));
});

test("E: an orphan dir is removed once its last activity leaves the retention window", async () => {
  const orphan = makeJobDir("job_orphan_old", 48 * HOURS);
  const retentionCutoff = new Date(Date.now() - 24 * HOURS);
  const policy = buildPurgePolicy(retentionCutoff, new Set<string>());

  const removed = await purgeExpiredJobs(policy.isExpired, policy.isProtected);

  assert.deepEqual(removed, ["job_orphan_old"]);
  assert.ok(!existsSync(orphan));
});

test("E: buildPurgePolicy encodes the retention + live-row rules (what runCleanup uses)", () => {
  const retentionCutoff = new Date(Date.now() - 24 * HOURS);
  const policy = buildPurgePolicy(retentionCutoff, new Set(["job_active"]));

  assert.equal(policy.isProtected("job_active"), true, "live job row → protected");
  assert.equal(policy.isProtected(PENDING_MARKER), true, "pending-upload marker → protected");
  assert.equal(policy.isProtected("job_orphan"), false, "no row → not protected");

  assert.equal(policy.isExpired(new Date(Date.now() - HOURS)), false, "recent activity → not expired");
  assert.equal(policy.isExpired(oldTime), true, "stale activity → expired");
  assert.equal(policy.isExpired(null), false, "null is never expired");
  assert.equal(policy.isExpired(new Date(retentionCutoff.getTime() + 1)), false, "just inside the window");
});

test("E: protection holds even when the retention window says expired", async () => {
  const staleButLive = makeJobDir("job_long_running", 72 * HOURS); // untouched for 3 days
  const retentionCutoff = new Date(Date.now() - 24 * HOURS);
  const policy = buildPurgePolicy(retentionCutoff, new Set(["job_long_running"]));
  // Sanity: the policy itself would call this dir expired…
  assert.equal(policy.isExpired(oldTime), true);

  const removed = await purgeExpiredJobs(policy.isExpired, policy.isProtected);
  assert.equal(removed.length, 0, "a live row outranks the retention window");
  assert.ok(existsSync(staleButLive));
});
