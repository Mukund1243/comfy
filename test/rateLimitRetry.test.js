import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RATE_LIMIT_RETRIES,
  RATE_LIMIT_WAIT_MS,
  RETRY_STALL_MS,
  isRateLimitError,
  rateLimitFailure,
  retryRateLimited,
} from "../lib/rateLimitRetry.js";

const T0 = Date.parse("2026-09-28T10:00:00Z");
const RATE_LIMITED = { state: "failed", error: "Seedream: 429 Too Many Requests" };

/**
 * An in-memory world: a talent record, a clock, and a claim store that -- like
 * Blob with allowOverwrite:false -- lets exactly one caller win each step.
 */
function world(overrides = {}) {
  const state = {
    talent: { id: "t1", promptId: "p0", retries: 0, workflowUrl: "blob://t1/workflow.json", ...overrides },
    clock: T0,
    claims: new Set(),
    submitted: [],
    submitError: null,
  };
  const deps = {
    now: () => state.clock,
    updateTalent: async (id, patch) => (state.talent = { ...state.talent, ...patch }),
    claimStep: async (id, step) => {
      const key = `${id}/${step}`;
      if (state.claims.has(key)) return false;
      state.claims.add(key);
      return true;
    },
    loadWorkflow: async (url) => ({ from: url }),
    submit: async (graph) => {
      if (state.submitError) throw state.submitError;
      state.submitted.push(graph);
      return `p${state.submitted.length}`;
    },
  };
  // Every poll reads the record fresh, as the status handler does.
  const poll = (job = RATE_LIMITED) => retryRateLimited({ ...state.talent }, job, deps);
  return { state, deps, poll };
}

test("recognises the rate-limit errors partner nodes actually return", () => {
  for (const message of [
    "429 Too Many Requests",
    "Seedream returned 429",
    "Rate limit exceeded",
    "rate-limited by upstream",
    "Comfy Cloud is rate limiting this account. Wait a moment and try again.",
    "too many requests",
  ]) assert.ok(isRateLimitError(message), message);

  for (const message of ["", null, undefined, "Out of credits", "input file doesn't exist", "4290 frames", "timeout"]) {
    assert.ok(!isRateLimitError(message), String(message));
  }
});

test("a non-rate-limit failure is final straight away", async () => {
  const { poll, state } = world();
  assert.equal(await poll({ state: "failed", error: "Invalid prompt: node 162" }), null);
  assert.equal(state.submitted.length, 0);
});

test("the first rate-limited poll schedules a wait instead of resubmitting", async () => {
  const { poll, state } = world();
  const result = await poll();
  assert.equal(result.state, "running");
  assert.equal(result.retryInSeconds, RATE_LIMIT_WAIT_MS / 1000);
  assert.equal(state.talent.rateLimitedAt, new Date(T0).toISOString());
  assert.equal(state.submitted.length, 0, "must not resubmit before the wait");
});

test("polls during the wait keep waiting and count down", async () => {
  const { poll, state } = world();
  await poll();
  state.clock = T0 + 30_000;
  const result = await poll();
  assert.equal(result.state, "running");
  assert.equal(result.retryInSeconds, 15);
  assert.equal(state.submitted.length, 0);
});

test("after the wait, the stored graph is resubmitted and the record follows the new job", async () => {
  const { poll, state } = world();
  await poll();
  state.clock = T0 + RATE_LIMIT_WAIT_MS;
  const result = await poll();
  assert.equal(result.status, "retrying");
  assert.deepEqual(state.submitted, [{ from: "blob://t1/workflow.json" }]);
  assert.equal(state.talent.promptId, "p1", "the record must point at the new job");
  assert.equal(state.talent.retries, 1);
  assert.equal(state.talent.rateLimitedAt, null, "the next failure must start a fresh wait");
});

test("the second retry waits twice as long, as upstream's 45s then 90s", async () => {
  const { poll, state } = world({ retries: 1 });
  const result = await poll();
  assert.equal(result.retryInSeconds, (RATE_LIMIT_WAIT_MS * 2) / 1000);
  state.clock = T0 + RATE_LIMIT_WAIT_MS;
  await poll();
  assert.equal(state.submitted.length, 0, "45s is not enough for the second attempt");
  state.clock = T0 + RATE_LIMIT_WAIT_MS * 2;
  await poll();
  assert.equal(state.submitted.length, 1);
  assert.equal(state.talent.retries, 2);
});

test("gives up once the retries are spent, and says how many were tried", async () => {
  const { poll } = world({ retries: RATE_LIMIT_RETRIES });
  assert.equal(await poll(), null);
  assert.match(rateLimitFailure(RATE_LIMIT_RETRIES), /after 2 automatic retries/);
  assert.match(rateLimitFailure(1), /after 1 automatic retry\./);
});

test("never claims to have retried a twin that could not", () => {
  const message = rateLimitFailure(0);
  assert.doesNotMatch(message, /0 automatic/);
  assert.match(message, /busy \(rate limited\)\. Wait a few minutes/);
});

test("a twin submitted before this change (no stored graph) fails rather than retrying", async () => {
  const { poll, state } = world({ workflowUrl: undefined });
  assert.equal(await poll(), null);
  assert.equal(state.submitted.length, 0);
});

test("many tabs polling at once resubmit exactly once", async () => {
  // The real bug to avoid: every open tab and the roster's resumePending poll
  // the same twin. A naive retry would submit once per poller -- precisely the
  // concurrent Seedream load that caused the 429 in the first place.
  const { poll, state } = world();
  await poll();
  state.clock = T0 + RATE_LIMIT_WAIT_MS;
  const results = await Promise.all(Array.from({ length: 8 }, () => poll()));
  assert.equal(state.submitted.length, 1, `submitted ${state.submitted.length} times`);
  assert.ok(results.every((r) => r.state === "running"), "losers must keep polling, not fail");
});

test("a claim that never produced a resubmit is abandoned after the stall window", async () => {
  const { poll, state, deps } = world();
  await poll();
  // Simulate a winner that took the claim and then died mid-request.
  await deps.claimStep("t1", "retry-1");
  state.clock = T0 + RATE_LIMIT_WAIT_MS + RETRY_STALL_MS - 1;
  assert.equal((await poll()).state, "running", "still inside the stall window");
  state.clock = T0 + RATE_LIMIT_WAIT_MS + RETRY_STALL_MS;
  assert.equal(await poll(), null, "must fail rather than poll forever");
});

test("rate limited again on the resubmit spends the attempt and waits for the next", async () => {
  const { poll, state } = world();
  await poll();
  state.clock = T0 + RATE_LIMIT_WAIT_MS;
  state.submitError = new Error("Comfy Cloud is rate limiting this account. Wait a moment and try again.");
  const result = await poll();
  assert.equal(result.state, "running");
  assert.equal(state.talent.retries, 1);
  assert.equal(state.talent.rateLimitedAt, new Date(T0 + RATE_LIMIT_WAIT_MS).toISOString());

  state.submitError = null;
  state.clock += RATE_LIMIT_WAIT_MS * 2;
  await poll();
  assert.equal(state.talent.retries, 2);
  assert.equal(state.submitted.length, 1, "the second attempt goes through");
});

test("any other resubmit error fails the twin now, with the real reason", async () => {
  const { poll, state } = world();
  await poll();
  state.clock = T0 + RATE_LIMIT_WAIT_MS;
  state.submitError = new Error("Comfy Cloud rejected your API key.");
  const result = await poll();
  assert.equal(result.state, "failed");
  assert.equal(result.error, "Comfy Cloud rejected your API key.");
  assert.equal(state.talent.status, "failed");
});
