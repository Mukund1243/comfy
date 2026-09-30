// ComfyUI Cloud has no per-job cost endpoint, only account-wide spend bucketed
// by hour (GET /api/billing/usage/timeseries). A generation's cost is
// approximated by summing the hourly buckets that overlap its run window -- an
// estimate, not an exact per-job figure: it counts whole hours, and anything
// else the same account ran in those hours.
const HOUR_MS = 60 * 60 * 1000;

// Renders take 3-11 minutes plus up to two rate-limit retries. The window ends
// when a poll notices the render finished, and if the tab was closed that can
// be hours later, which would sum hours of unrelated spend into one twin.
export const MAX_USAGE_WINDOW_MS = 30 * 60 * 1000;

export const USAGE_NOTE = "Estimated from Comfy Cloud's hourly usage buckets - may include other "
  + "activity on this account during the same hour(s).";

/** The query window: whole hours covering [startedAt, endedAt], plus one hour of slack. */
export function usageQuery(startedAt, endedAt) {
  return new URLSearchParams({
    granularity: "hour",
    group_by: "model",
    starting_on: new Date(Math.floor(startedAt / HOUR_MS) * HOUR_MS).toISOString(),
    ending_before: new Date(Math.ceil(endedAt / HOUR_MS) * HOUR_MS + HOUR_MS).toISOString(),
  });
}

/** Sums cost_micros of every bucket overlapping [startedAt, endedAt], in USD. */
export function sumOverlappingUsd(buckets, startedAt, endedAt) {
  let micros = 0;
  for (const bucket of buckets || []) {
    const start = Date.parse(bucket?.period_start);
    const end = Date.parse(bucket?.period_end);
    const cost = Number(bucket?.cost_micros);
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(cost)) continue;
    if (start < endedAt && end > startedAt) micros += cost;
  }
  return micros / 1_000_000;
}

/** Ends the window at completion, but never further than the cap from its start. */
export function cappedEnd(startedAt, endedAt) {
  return Math.min(endedAt, startedAt + MAX_USAGE_WINDOW_MS);
}

/**
 * { estimatedUsd, note } for one run window, or null when it cannot be
 * estimated. Never throws: a missing estimate must not fail a finished twin.
 */
export async function estimateUsageUsd({ endpoint, apiKey, startedAt, endedAt, fetchImpl = fetch }) {
  if (!Number.isFinite(startedAt) || !Number.isFinite(endedAt) || endedAt < startedAt) return null;
  try {
    const url = `${endpoint}/api/billing/usage/timeseries?${usageQuery(startedAt, endedAt)}`;
    const response = await fetchImpl(url, { headers: { "X-API-Key": apiKey } });
    if (!response.ok) return null;
    const data = await response.json();
    return { estimatedUsd: sumOverlappingUsd(data?.buckets, startedAt, endedAt), note: USAGE_NOTE };
  } catch {
    return null;
  }
}

/** Adds a new estimate onto an existing one, e.g. a voice sample regenerated later. */
export function addUsage(prior, next) {
  if (!next) return prior ?? null;
  return { estimatedUsd: (prior?.estimatedUsd || 0) + next.estimatedUsd, note: next.note };
}
