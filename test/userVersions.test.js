import assert from "node:assert/strict";
import { test } from "node:test";

process.env.USER_ENCRYPTION_KEY ??= "test-key-for-version-walk-tests";
const { newestVersion } = await import("../lib/userStore.js");

const opts = { maxProbed: 40, settleMs: 1 };

/**
 * Reader over a set of existing versions. A `flaky` version reads as missing
 * for its first `misses` reads. Blob can hide a written blob for ~2s, which is
 * several retries' worth -- so one retry is not enough to paper over it, and a
 * correct walk must not conclude anything from the gap alone.
 */
function reader(existing, flaky = new Set(), misses = 3) {
  const seen = new Map();
  const reads = [];
  const readAt = async (n) => {
    reads.push(n);
    if (!existing.has(n)) return null;
    if (flaky.has(n)) {
      const count = (seen.get(n) ?? 0) + 1;
      seen.set(n, count);
      if (count <= misses) return null;
    }
    return `v${n}`;
  };
  return { readAt, reads };
}

test("returns the newest version", async () => {
  const { readAt } = reader(new Set([1, 2, 3]));
  assert.deepEqual(await newestVersion(readAt, opts), { value: "v3", version: 3 });
});

test("a transient miss below the newest never returns an older record", async () => {
  // v4 reads as missing once, but v5 exists -- so v4 cannot be the end of the list.
  const { readAt } = reader(new Set([1, 2, 3, 4, 5]), new Set([4]));
  const found = await newestVersion(readAt, opts);
  assert.equal(found.version, 5, "must not stop at the gap and serve v3");
});

test("a newest version still settling is found by the retry", async () => {
  // Misses once, so the single confirming retry picks it up.
  const { readAt } = reader(new Set([1, 2, 3]), new Set([3]), 1);
  assert.equal((await newestVersion(readAt, opts)).version, 3);
});

test("walks past a full batch", async () => {
  const existing = new Set(Array.from({ length: 20 }, (_, i) => i + 1));
  const { readAt } = reader(existing);
  assert.equal((await newestVersion(readAt, opts)).version, 20);
});

test("probes the first batch concurrently, not one at a time", async () => {
  const { readAt, reads } = reader(new Set([1]));
  await newestVersion(readAt, opts);
  // The whole first window is requested before any result is acted on.
  assert.deepEqual(reads.slice(0, 4), [1, 2, 3, 4]);
});

test("returns null when no version exists", async () => {
  const { readAt } = reader(new Set());
  assert.equal(await newestVersion(readAt, opts), null);
});

test("stops at maxProbed instead of running away", async () => {
  const existing = new Set(Array.from({ length: 100 }, (_, i) => i + 1));
  const { readAt } = reader(existing);
  assert.equal((await newestVersion(readAt, opts)).version, 40);
});

test("a gap in the last slot of a window is still not the end", async () => {
  // The window ends exactly on the invisible version, so contiguity inside the
  // window proves nothing -- only looking past the gap does.
  const { readAt } = reader(new Set([1, 2, 3, 4, 5]), new Set([4]));
  assert.equal((await newestVersion(readAt, opts)).version, 5);
});

test("a normal read costs one window plus one confirmation", async () => {
  const { readAt, reads } = reader(new Set([1, 2, 3]));
  await newestVersion(readAt, opts);
  assert.ok(reads.length <= 8, `expected a small number of probes, got ${reads.length}`);
});
