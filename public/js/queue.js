import { createTalent, cancelGeneration, getTalentStatus } from "./api.js";
import { encodeForUpload, toBase64Image } from "./uploads.js";
import { showToast } from "./util.js";
import { refresh } from "./router.js";

const POLL_INTERVAL_MS = 5000;
// A render takes 3-11 minutes; a rate-limited one waits 45s then 90s and
// reruns its failed nodes, so the ceiling has to cover two retries.
const MAX_WAIT_MS = 30 * 60 * 1000;

const queue = [];
let processing = false;
const listeners = new Set();

function notify() {
  const snapshot = getQueueSnapshot();
  listeners.forEach((fn) => fn(snapshot));
}

export function onQueueChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function getQueueSnapshot() {
  return queue.map(({ id, name, status, talent, errorMessage }) => ({ id, name, status, talent, errorMessage }));
}

export function getJob(id) {
  return queue.find((job) => job.id === id) ?? null;
}

export function enqueueGeneration(name, payload) {
  const id = crypto.randomUUID();
  queue.push({
    id,
    name,
    payload,
    status: "queued",
    talentId: null,
    cancelled: false,
    talent: null,
    errorMessage: null,
  });
  notify();
  processQueue();
  return id;
}

export function cancelQueuedJob(id) {
  const job = queue.find((item) => item.id === id);
  if (!job) return;
  if (job.status === "generating") {
    job.cancelled = true;
    if (job.talentId) cancelGeneration(job.talentId).catch(() => {});
  } else if (job.status === "queued") {
    queue.splice(queue.indexOf(job), 1);
    notify();
  }
}

/**
 * The render runs for 3-11 minutes, far past any serverless request limit, so
 * the submit returns a pending talent and the wait happens here in the browser.
 */
async function waitForTalent(job) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < MAX_WAIT_MS) {
    if (job.cancelled) throw Object.assign(new Error("Cancelled."), { name: "AbortError" });

    const status = await getTalentStatus(job.talentId);
    if (status.state === "success") return status.talent;
    if (status.state === "failed") throw new Error(status.error || "Generation failed.");
    if (status.state === "cancelled") {
      throw Object.assign(new Error("Cancelled."), { name: "AbortError" });
    }

    await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
  }

  throw new Error("Timed out after 30 minutes. The job may still finish in Comfy Cloud.");
}

async function processQueue() {
  if (processing) return;
  const next = queue.find((job) => job.status === "queued");
  if (!next) return;
  processing = true;

  next.status = "generating";
  notify();

  try {
    // Encoding is deferred to here so queued jobs hold File handles rather than
    // megabytes of base64 strings.
    const { payload } = next;
    const sourceFiles = [...payload.referenceFiles];
    if (payload.clientOutfitFile) sourceFiles.push(payload.clientOutfitFile);
    // Audio first, and encoded on its own -- encodeForUpload downscales images,
    // which would corrupt it. Its size is then reserved out of the image budget
    // so the two together stay inside one limit; budgeting images alone is what
    // let the request exceed Vercel's body limit and answer 413.
    const audio = payload.voiceFile ? await toBase64Image(payload.voiceFile) : null;
    const encoded = await encodeForUpload(sourceFiles, payload.voiceFile?.size ?? 0);

    const pending = await createTalent({
      name: payload.name,
      traitHeight: payload.traitHeight,
      traitEyes: payload.traitEyes,
      traitHair: payload.traitHair,
      mode: payload.mode,
      wardrobe: payload.wardrobe,
      selectedEditorialNodeId: payload.selectedEditorialNodeId,
      referenceImages: encoded.slice(0, 4),
      clientOutfitImage: payload.clientOutfitFile ? encoded[4] : null,
      audio,
      voiceScript: payload.voiceScript,
      voiceTrimDuration: payload.voiceTrimDuration,
    });

    next.talentId = pending.id;
    notify();

    const talent = await waitForTalent(next);
    next.status = "done";
    next.talent = talent;
    notify();
    showToast(`"${talent.name}" generated and saved to the library.`);
  } catch (error) {
    const cancelled = error?.name === "AbortError";
    next.status = "error";
    next.errorMessage = cancelled ? "Cancelled." : error.message;
    notify();
    if (!cancelled) showToast(`"${next.name}" failed: ${error.message}`, true);
  } finally {
    const index = queue.indexOf(next);
    if (index !== -1) queue.splice(index, 1);
    processing = false;
    notify();
    refresh();
    processQueue();
  }
}
