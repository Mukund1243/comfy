import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MAX_USAGE_WINDOW_MS,
  addUsage,
  cappedEnd,
  estimateUsageUsd,
  sumOverlappingUsd,
  usageQuery,
} from "../lib/usageEstimate.js";

const at = (iso) => Date.parse(iso);
const bucket = (start, end, micros) => ({ period_start: start, period_end: end, cost_micros: micros });

test("sums only the hourly buckets the run window overlaps", () => {
  const buckets = [
    bucket("2026-09-30T09:00:00Z", "2026-09-30T10:00:00Z", 1_000_000),
    bucket("2026-09-30T10:00:00Z", "2026-09-30T11:00:00Z", 2_500_000),
    bucket("2026-09-30T11:00:00Z", "2026-09-30T12:00:00Z", 400_000),
    bucket("2026-09-30T12:00:00Z", "2026-09-30T13:00:00Z", 9_000_000),
  ];
  // 10:55 -> 11:05 straddles two hours.
  assert.equal(sumOverlappingUsd(buckets, at("2026-09-30T10:55:00Z"), at("2026-09-30T11:05:00Z")), 2.9);
  // A window inside one hour counts only that hour.
  assert.equal(sumOverlappingUsd(buckets, at("2026-09-30T10:10:00Z"), at("2026-09-30T10:20:00Z")), 2.5);
});

test("a window ending exactly on an hour does not pull in the next hour", () => {
  const buckets = [
    bucket("2026-09-30T10:00:00Z", "2026-09-30T11:00:00Z", 1_000_000),
    bucket("2026-09-30T11:00:00Z", "2026-09-30T12:00:00Z", 5_000_000),
  ];
  assert.equal(sumOverlappingUsd(buckets, at("2026-09-30T10:30:00Z"), at("2026-09-30T11:00:00Z")), 1);
});

test("ignores malformed buckets instead of producing NaN", () => {
  const buckets = [
    bucket("2026-09-30T10:00:00Z", "2026-09-30T11:00:00Z", 1_000_000),
    bucket("not a date", "2026-09-30T11:00:00Z", 7_000_000),
    bucket("2026-09-30T10:00:00Z", "2026-09-30T11:00:00Z", "lots"),
    null,
  ];
  assert.equal(sumOverlappingUsd(buckets, at("2026-09-30T10:10:00Z"), at("2026-09-30T10:20:00Z")), 1);
  assert.equal(sumOverlappingUsd(undefined, 0, 1), 0);
});

test("queries whole hours around the window, with an hour of slack after", () => {
  const q = usageQuery(at("2026-09-30T10:55:00Z"), at("2026-09-30T11:05:00Z"));
  assert.equal(q.get("granularity"), "hour");
  assert.equal(q.get("starting_on"), "2026-09-30T10:00:00.000Z");
  assert.equal(q.get("ending_before"), "2026-09-30T13:00:00.000Z");
});

test("a twin finalised hours later is not charged for those hours", () => {
  // The tab was closed; resumePending finalised the render the next morning.
  const start = at("2026-09-30T10:00:00Z");
  const end = cappedEnd(start, at("2026-10-01T09:00:00Z"));
  assert.equal(end - start, MAX_USAGE_WINDOW_MS);
  assert.equal(cappedEnd(start, start + 5 * 60_000), start + 5 * 60_000, "a normal render is not cut short");
});

test("returns null rather than failing the twin when billing is unavailable", async () => {
  const args = { endpoint: "https://x", apiKey: "k", startedAt: 1_000, endedAt: 2_000 };
  assert.equal(await estimateUsageUsd({ ...args, fetchImpl: async () => ({ ok: false }) }), null);
  assert.equal(await estimateUsageUsd({ ...args, fetchImpl: async () => { throw new Error("offline"); } }), null);
  assert.equal(await estimateUsageUsd({ ...args, fetchImpl: async () => ({ ok: true, json: async () => { throw new Error("bad json"); } }) }), null);
  assert.equal(await estimateUsageUsd({ ...args, startedAt: undefined, fetchImpl: async () => { throw new Error("must not call"); } }), null);
  assert.equal(await estimateUsageUsd({ ...args, startedAt: 5_000, endedAt: 1_000, fetchImpl: async () => { throw new Error("must not call"); } }), null);
});

test("calls the billing endpoint with the user's key and returns the estimate", async () => {
  let seen = null;
  const fetchImpl = async (url, init) => {
    seen = { url, key: init.headers["X-API-Key"] };
    return { ok: true, json: async () => ({ buckets: [bucket("2026-09-30T10:00:00Z", "2026-09-30T11:00:00Z", 1_230_000)] }) };
  };
  const usage = await estimateUsageUsd({
    endpoint: "https://cloud.comfy.org", apiKey: "comfyui-test", fetchImpl,
    startedAt: at("2026-09-30T10:10:00Z"), endedAt: at("2026-09-30T10:20:00Z"),
  });
  assert.equal(usage.estimatedUsd, 1.23);
  assert.match(usage.note, /estimate|Estimated/);
  assert.match(seen.url, /^https:\/\/cloud\.comfy\.org\/api\/billing\/usage\/timeseries\?/);
  assert.equal(seen.key, "comfyui-test");
});

test("a later voice sample adds to the twin's estimate instead of replacing it", () => {
  const first = { estimatedUsd: 1.5, note: "n" };
  assert.deepEqual(addUsage(first, { estimatedUsd: 0.25, note: "n" }), { estimatedUsd: 1.75, note: "n" });
  assert.deepEqual(addUsage(null, { estimatedUsd: 0.25, note: "n" }), { estimatedUsd: 0.25, note: "n" });
  assert.equal(addUsage(first, null), first, "a failed estimate must not wipe the earlier one");
  assert.equal(addUsage(undefined, null), null);
});
