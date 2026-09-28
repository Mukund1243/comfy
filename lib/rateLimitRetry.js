// Partner nodes answer 429 when too many of their calls land at once, and the
// three Seedream editorials run concurrently inside a single render. Upstream
// retries by resubmitting the same graph, which reuses Comfy's cached node
// results, so only the nodes that failed run again.
export const RATE_LIMIT_RETRIES = 2;
export const RATE_LIMIT_WAIT_MS = 45_000;
// A retry whose claim was won but whose resubmit never landed (the function
// died mid-request) would otherwise poll as "retrying" forever.
export const RETRY_STALL_MS = 120_000;

export function isRateLimitError(message) {
  return /rate.?limit|\b429\b|too many requests/i.test(String(message || ""));
}

export function rateLimitFailure(retries) {
  // Twins submitted before retries existed carry no stored workflow, so
  // they never retried; do not claim "after 0 automatic retries".
  const tried = retries > 0
    ? ` and the render still failed after ${retries} automatic ${retries === 1 ? "retry" : "retries"}`
    : "";
  return `The image service was busy (rate limited)${tried}. Wait a few minutes, then generate this twin again.`;
}

const waiting = (attempt, extra = {}) => ({ state: "running", status: "rate_limited", attempt, ...extra });

/**
 * What a rate-limited render does next, or null once the failure is final.
 *
 * Upstream waits 45s/90s inside the request and resubmits. That cannot work
 * here: the render is submit-then-poll, so no request is alive to wait in, and
 * a 90s sleep plus a second render would blow Vercel's 300s limit anyway. The
 * wait is a timestamp on the record instead, and whichever poll arrives after
 * it resubmits -- exactly one of them, however many tabs are polling.
 *
 * deps: updateTalent(id, patch), claimStep(id, step) -> bool,
 *       loadWorkflow(url) -> graph, submit(graph) -> promptId, now() -> ms.
 */
export async function retryRateLimited(talent, job, deps) {
  const { updateTalent, claimStep, loadWorkflow, submit, now = Date.now } = deps;
  const retries = talent.retries ?? 0;
  if (!isRateLimitError(job.error) || retries >= RATE_LIMIT_RETRIES || !talent.workflowUrl) return null;

  const attempt = retries + 1;
  const waitMs = RATE_LIMIT_WAIT_MS * attempt;
  if (!talent.rateLimitedAt) {
    await updateTalent(talent.id, { rateLimitedAt: new Date(now()).toISOString() });
    return waiting(attempt, { retryInSeconds: waitMs / 1000 });
  }

  const elapsed = now() - Date.parse(talent.rateLimitedAt);
  if (elapsed < waitMs) return waiting(attempt, { retryInSeconds: Math.ceil((waitMs - elapsed) / 1000) });

  if (!(await claimStep(talent.id, `retry-${attempt}`))) {
    // Another poll owns this attempt. Keep waiting -- unless it has had long
    // enough to resubmit and plainly never did.
    if (elapsed < waitMs + RETRY_STALL_MS) return waiting(attempt, { status: "retrying" });
    return null;
  }

  try {
    const promptId = await submit(await loadWorkflow(talent.workflowUrl));
    await updateTalent(talent.id, { promptId, retries: attempt, rateLimitedAt: null });
    console.log(`Talent ${talent.id}: rate limited, resubmitted as attempt ${attempt} (${promptId}).`);
    return waiting(attempt, { status: "retrying" });
  } catch (error) {
    if (!isRateLimitError(error?.message)) {
      // Anything else (a revoked key, say) is final, and says so now rather
      // than stalling into a misleading "the service was busy".
      const message = error instanceof Error ? error.message : "Could not resubmit the render.";
      const updated = await updateTalent(talent.id, { status: "failed", error: message });
      return { state: "failed", error: message, talent: updated };
    }
    // Rate limited again on the resubmit itself: this attempt is spent, and
    // the next poll either waits for the following one or gives up.
    await updateTalent(talent.id, { retries: attempt, rateLimitedAt: new Date(now()).toISOString() });
    return waiting(attempt);
  }
}
