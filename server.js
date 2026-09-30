import http from "node:http";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

import { isRateLimitError, rateLimitFailure, retryRateLimited } from "./lib/rateLimitRetry.js";
import { addUsage, cappedEnd, estimateUsageUsd } from "./lib/usageEstimate.js";
import {
  TALENT_ASSET_NODES,
  WARDROBE_ITEMS,
  buildComfyUIPayload,
  getWorkflowSummary,
  imageRef,
  loadWorkflowGraph,
  patchImageNodes,
  usedWardrobeItems,
} from "./lib/workflow.js";
import {
  addTalent,
  deleteTalent,
  getTalent,
  listTalents,
  updateTalent,
  updateTalentOwner,
  updateTalentAsset,
} from "./lib/talentStore.js";
import { del as blobDel, list as blobList, put } from "@vercel/blob";
import { loadVoiceWorkflowGraph, buildVoiceCloningPayload } from "./lib/voiceWorkflow.js";
import {
  createSessionCookie,
  clearSessionCookie,
  getSessionUserId,
  verifyPassword,
} from "./lib/auth.js";
import {
  createUser,
  getUserByEmail,
  getUserById,
  listUsers,
  updateApiKey,
} from "./lib/userStore.js";
import { isEncryptionConfigured } from "./lib/secretBox.js";

// Vercel connects a Blob store one of two ways: an explicit read-write token,
// or BLOB_STORE_ID plus the runtime OIDC token, which is what the dashboard
// wires up now. Accept either, or a connected store looks like no store at all
// and the app silently falls back to a filesystem it cannot write to.
const useBlobStorage = () =>
  Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);

// Fail at boot rather than at the first signup: without this key user records
// cannot be sealed, and the failure would otherwise surface as a generic
// "Signup failed" long after deploy.
const STORAGE_UNAVAILABLE = "Account storage is unavailable, so this deployment cannot sign anyone in. Check that a Blob store is connected.";

/** Distinguishes "this deployment cannot store anything" from a bad request. */
function isStorageFailure(error) {
  const code = error?.code ?? "";
  const message = error?.message ?? "";
  return ["EROFS", "EACCES", "ENOSPC", "EPERM", "ENOENT"].includes(code)
    || /Vercel Blob|suspended|store not found|unauthorized|too many requests|rate limit/i.test(message);
}

function assertStorageConfigured() {
  if (useBlobStorage() && !isEncryptionConfigured()) {
    throw new Error("USER_ENCRYPTION_KEY must be set when BLOB_READ_WRITE_TOKEN is present.");
  }

  // Deliberately a warning, not a throw: crashing would take /api/health down
  // with it and remove the only way to see what is misconfigured.
  if (process.env.VERCEL && !useBlobStorage()) {
    console.error(
      "No Blob store is connected (neither BLOB_READ_WRITE_TOKEN nor BLOB_STORE_ID is set). "
      + "Storage has fallen back to the local filesystem, "
      + "which is read-only here, so every account operation will fail. Connect a Blob store.",
    );
  }
}

const ROOT = resolve(".");
const PUBLIC_DIR = join(ROOT, "public");
const GENERATED_DIR = join(PUBLIC_DIR, "generated");
const COMFYUI_ENV_PATH = resolve("C:/Users/Administrator/Documents/Comfyui/.env.local");


const PORT = Number.parseInt(process.env.PORT ?? "3000", 10);
const COMFYUI_ENDPOINT = process.env.COMFYUI_URL ?? "https://cloud.comfy.org";

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function loadDotEnv(filePath) {
  if (!existsSync(filePath)) return;
  const text = readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index === -1) continue;
    const key = trimmed.slice(0, index).trim();
    const value = trimmed.slice(index + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[key]) process.env[key] = value;
  }
}

loadDotEnv(COMFYUI_ENV_PATH);
loadDotEnv(resolve(ROOT, ".env.local"));
loadDotEnv(resolve(ROOT, ".env"));

function send(res, statusCode, payload, headers = {}) {
  const body = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    "Content-Type":
      typeof payload === "string"
        ? "text/plain; charset=utf-8"
        : "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    ...headers,
  });
  res.end(body);
}

function sendJson(res, data, status = 200, headers = {}) {
  send(res, status, data, headers);
}

/**
 * Enough of the key to compare against the one in your password manager,
 * never enough to use. This is how a stale stored key is told apart from a
 * genuinely wrong one without anybody pasting a secret into a chat or a ticket.
 */
function keyFingerprint(key) {
  if (!key) return null;
  return `${key.slice(0, 12)}…${key.slice(-4)} (${key.length} chars)`;
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email,
    hasApiKey: Boolean(user.comfyApiKey),
    keyFingerprint: keyFingerprint(user.comfyApiKey),
  };
}

async function getOptionalUser(req) {
  const uid = getSessionUserId(req);
  if (!uid) return null;
  return await getUserById(uid);
}

async function requireAuth(req, res) {
  const uid = getSessionUserId(req);
  if (!uid) {
    sendJson(res, { error: "Authentication required" }, 401);
    return null;
  }
  const user = await getUserById(uid);
  if (!user) {
    sendJson(res, { error: "Authentication required" }, 401);
    return null;
  }
  return user;
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return {};

  try {
    return JSON.parse(raw);
  } catch {
    // Surface something a user can act on instead of a raw parser message.
    const error = new Error("Request body was not valid JSON.");
    error.status = 400;
    throw error;
  }
}

async function serveStatic(res, pathname) {
  const safeName = pathname === "/" ? "/index.html" : pathname;
  const filePath = join(PUBLIC_DIR, safeName);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    sendJson(res, { error: "Forbidden" }, 403);
    return;
  }

  try {
    const data = await readFile(filePath);
    const headers = {
      "Content-Type": CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
    };
    if (safeName.startsWith("/generated/")) {
      headers["Content-Disposition"] = `attachment; filename="${basename(filePath)}"`;
    }
    res.writeHead(200, headers);
    res.end(data);
  } catch {
    sendJson(res, { error: "Not found" }, 404);
  }
}

function normalizeBody(fields = {}) {
  const body = { ...fields };
  for (const key of ["seed", "width", "height"]) {
    if (body[key] !== undefined && body[key] !== "") {
      body[key] = Number(body[key]);
    }
  }

  for (const key of ["wardrobe", "references"]) {
    if (typeof body[key] === "string" && body[key].trim()) {
      try {
        body[key] = JSON.parse(body[key]);
      } catch {
        // Keep raw string if parsing fails.
      }
    }
  }

  return body;
}

const REQUIRED_REFERENCES = 4;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

/**
 * Turns the base64 images from a JSON body into the { filename, type, buffer }
 * shape uploadImage expects. Images travel as JSON rather than multipart
 * because Vercel rejects multipart bodies of real image data above ~1.2 MB,
 * while a JSON body carries 4 MB. Throws a user-facing message on bad input
 * rather than letting a malformed upload reach Comfy Cloud.
 */
function decodeImages(entries, label) {
  if (!Array.isArray(entries)) {
    const error = new Error(`Missing ${label} images.`);
    error.status = 400;
    throw error;
  }

  return entries.map((entry, index) => {
    const position = `${label} ${index + 1}`;
    const fail = (message) => {
      const error = new Error(message);
      error.status = 400;
      throw error;
    };

    if (!entry || typeof entry.data !== "string" || !entry.data) fail(`${position} is missing image data.`);

    const type = typeof entry.type === "string" && entry.type.startsWith("image/") ? entry.type : "image/jpeg";
    const buffer = Buffer.from(entry.data, "base64");
    if (!buffer.length) fail(`${position} decoded to an empty image.`);
    if (buffer.length > MAX_IMAGE_BYTES) {
      fail(`${position} is larger than ${Math.round(MAX_IMAGE_BYTES / 1024 / 1024)} MB.`);
    }

    const filename = typeof entry.name === "string" && entry.name.trim()
      ? entry.name.trim().slice(0, 120)
      : `${label.replace(/\s+/g, "-")}-${index + 1}.jpg`;

    return { filename, type, buffer };
  });
}

const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

/**
 * Turns the base64 audio entry from a JSON body into the { filename, type,
 * buffer } shape uploadImage expects. Voice samples travel as JSON for the same
 * reason images do: Vercel rejects multipart bodies of real binary above ~1.2 MB.
 */
function decodeAudioFile(entry) {
  const fail = (message) => {
    const error = new Error(message);
    error.status = 400;
    throw error;
  };

  if (!entry || typeof entry.data !== "string" || !entry.data) fail("Voice sample is missing audio data.");

  const type = typeof entry.type === "string" && entry.type.startsWith("audio/") ? entry.type : "audio/mpeg";
  const buffer = Buffer.from(entry.data, "base64");
  if (!buffer.length) fail("Voice sample decoded to empty audio.");
  if (buffer.length > MAX_AUDIO_BYTES) {
    fail(`Voice sample is larger than ${Math.round(MAX_AUDIO_BYTES / 1024 / 1024)} MB.`);
  }

  const filename = typeof entry.name === "string" && entry.name.trim()
    ? entry.name.trim().slice(0, 120)
    : "voice-sample.mp3";

  return { filename, type, buffer };
}

async function uploadImage(file, apiKey) {
  const form = new FormData();
  form.set("image", new Blob([file.buffer], { type: file.type || "application/octet-stream" }), file.filename || "reference.png");
  form.set("type", "input");
  form.set("overwrite", "true");

  const response = await fetch(`${COMFYUI_ENDPOINT}/api/upload/image`, {
    method: "POST",
    headers: { "X-API-Key": apiKey },
    body: form,
  });

  const body = await readResponse(response);
  if (!response.ok) {
    throw comfyError(response.status, body, "image upload");
  }

  const data = JSON.parse(body);
  return {
    filename: data.filename || data.name,
    subfolder: data.subfolder || "",
    type: data.type || "input",
  };
}

const WARDROBE_DIR = resolve(PUBLIC_DIR, "assets", "wardrobe");

/**
 * Uploads only the garments this twin wears -- at most a shirt and pants, or one
 * dress, so roughly 1.7-3.6 MB rather than the 18 MB of the whole rack.
 *
 * The filename is deterministic and uploadImage already sends overwrite=true,
 * so re-uploading is idempotent: Comfy replaces the bytes instead of piling up
 * Shirt-A_00001.png copies.
 *
 * ponytail: re-uploads on every generation rather than caching what a key
 * already has. Bookkeeping that can go stale would reintroduce exactly this bug
 * while hiding it; if the cost ever shows up in practice, cache the uploaded
 * name per key and re-upload on the first "doesn't exist" failure.
 */
async function uploadWardrobe(wardrobe, apiKey) {
  const uploaded = {};
  for (const itemId of usedWardrobeItems(wardrobe)) {
    const item = WARDROBE_ITEMS[itemId];
    if (!item) continue;
    const buffer = await readFile(join(WARDROBE_DIR, item.file));
    const stored = await uploadImage(
      { buffer, filename: item.file, type: "image/png" },
      apiKey,
    );
    uploaded[itemId] = imageRef(stored);
  }
  return uploaded;
}

async function submitWorkflow(workflow, apiKey) {
  const response = await fetch(`${COMFYUI_ENDPOINT}/api/prompt`, {
    method: "POST",
    headers: {
      "X-API-Key": apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      prompt: workflow,
      extra_data: {
        api_key_comfy_org: apiKey,
      },
    }),
  });
  const body = await readResponse(response);
  if (!response.ok) {
    throw comfyError(response.status, body, "workflow submit");
  }
  const data = JSON.parse(body);
  return data.prompt_id;
}

// Comfy Cloud reports "success" on completion, not "completed" -- the value the
// old poller looked for, which is why it never resolved. "lost" means the GPU
// server running the job died.
const DONE_STATES = new Set(["success", "completed"]);
const FAILED_STATES = new Set(["failed", "error", "cancelled", "canceled", "lost", "timeout", "expired"]);

function normalizeState(status) {
  const value = String(status || "").toLowerCase();
  if (DONE_STATES.has(value)) return "success";
  if (FAILED_STATES.has(value)) return "failed";
  return "running";
}

/**
 * Comfy Cloud packs a JSON blob into error_message. Any job carrying one is
 * dead regardless of the status string, so unknown terminal states cannot
 * strand the client in an endless poll.
 */
function describeJobError(job) {
  const raw = job?.error_message;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed.exception_message || parsed.message || raw;
  } catch {
    return raw;
  }
}

async function comfyGet(path, apiKey) {
  const response = await fetch(`${COMFYUI_ENDPOINT}${path}`, { headers: { "X-API-Key": apiKey } });
  const body = await readResponse(response);
  if (!response.ok) {
    throw comfyError(response.status, body, path);
  }
  return body ? JSON.parse(body) : null;
}

/**
 * One non-blocking look at a job. Renders take 3-11 minutes, far past any
 * serverless request limit, so nothing here ever waits on the render.
 */
async function readJobState(promptId, apiKey) {
  const job = await comfyGet(`/api/job/${encodeURIComponent(promptId)}/status`, apiKey);
  const jobError = describeJobError(job);
  const state = jobError ? "failed" : normalizeState(job?.status);

  if (state === "failed") return { state, status: job?.status, error: jobError || "Comfy Cloud job failed." };
  if (state === "running") return { state, status: job?.status };

  const history = await comfyGet(`/api/history_v2/${encodeURIComponent(promptId)}`, apiKey);
  return { state, status: job?.status, outputs: history?.[promptId]?.outputs || {} };
}

async function interruptComfyJob(promptId, apiKey) {
  const headers = { "X-API-Key": apiKey, "Content-Type": "application/json" };
  try {
    await fetch(`${COMFYUI_ENDPOINT}/api/interrupt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt_id: promptId }),
    });
  } catch {
    // Best-effort: cloud endpoint may not support this, ignore failures.
  }
  try {
    await fetch(`${COMFYUI_ENDPOINT}/api/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({ delete: [promptId] }),
    });
  } catch {
    // Best-effort: cloud endpoint may not support this, ignore failures.
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function readResponse(response) {
  return await response.text();
}

/**
 * Turns a Comfy Cloud failure into something a user can act on.
 *
 * The raw body was being sent straight to the browser, so a rejected key showed
 * up in the wizard as `{"code":"UNAUTHORIZED","message":"Unauthorized"}`, which
 * says nothing about what to do. The detail still goes to the server log.
 */
function describeComfyError(status, body, context) {
  console.error(`Comfy Cloud ${context} failed (${status}):`, String(body).slice(0, 500));

  // Checked before the status ladder: Comfy sends this on whichever status the
  // endpoint happens to use, and read as a bare 401 it sends people off to
  // re-copy a key that was never the problem.
  if (String(body).includes("FREE_TIER_NOT_ALLOWED")) {
    return "This Comfy Cloud account is on the free tier, which cannot use the API at all. "
      + "API access needs a paid Comfy Cloud plan — upgrade at comfy.org/cloud/pricing, then "
      + "re-save your key from the account menu (top right).";
  }

  if (status === 401 || status === 403) {
    return "Comfy Cloud rejected your API key. Open the account menu (top right) and re-save it — "
      + "copy the whole key from platform.comfy.org/profile/api-keys, and check your Comfy Cloud "
      + "subscription is active.";
  }
  if (status === 402) {
    return "Your Comfy Cloud account is out of credits. Use Add credits in the header, then try again.";
  }
  if (status === 429) {
    return "Comfy Cloud is rate limiting this account. Wait a moment and try again.";
  }
  if (status >= 500) {
    return "Comfy Cloud is not responding right now. Try again shortly.";
  }
  return `Comfy Cloud could not process this request (${status}).`;
}

/** An explicit rejection of the key, as opposed to any other Comfy failure. */
function isKeyRejection(status) {
  return status === 401 || status === 403;
}

const KEY_CHECK_PATH = "/api/queue";
const KEY_CHECK_TIMEOUT_MS = 8000;

/**
 * Checks a key with Comfy Cloud before it is stored.
 *
 * Without this the key was accepted unconditionally, so a wrong one was only
 * discovered at the end of the wizard as an opaque UNAUTHORIZED. /api/queue is
 * the cheapest authenticated GET: no path parameters, no body, ~0.5s.
 *
 * Deliberately fails OPEN. Only an explicit rejection blocks the save; a
 * timeout, an outage, or any unexpected status stores the key with a warning,
 * because Comfy being unreachable must not stop someone saving a key they know
 * is good.
 */
async function verifyComfyKey(apiKey) {
  try {
    const response = await fetch(`${COMFYUI_ENDPOINT}${KEY_CHECK_PATH}`, {
      headers: { "X-API-Key": apiKey },
      signal: AbortSignal.timeout(KEY_CHECK_TIMEOUT_MS),
    });

    const body = response.ok ? "" : await readResponse(response).catch(() => "");

    // A plan that cannot use the API at all is as good a rejection as a bad key.
    if (isKeyRejection(response.status) || body.includes("FREE_TIER_NOT_ALLOWED")) {
      return { ok: false, message: describeComfyError(response.status, body, "key check") };
    }
    if (response.status === 402) {
      return { ok: true, warning: "Key saved, but your Comfy Cloud account has no credits." };
    }
    return { ok: true };
  } catch (error) {
    console.warn("Could not verify the API key with Comfy Cloud:", error.message);
    return { ok: true, warning: "Key saved, but Comfy Cloud could not be reached to check it." };
  }
}

/**
 * Builds the error thrown for a Comfy failure.
 *
 * Comfy's status is deliberately NOT reused as our own: a 401 from us means the
 * caller's session is invalid, which is a different thing from Comfy rejecting
 * the account's API key. Anything the user can fix answers 400; an upstream
 * outage answers 502. The original status rides along for callers that need it.
 */
function comfyError(status, body, context) {
  const error = new Error(describeComfyError(status, body, context));
  error.comfyStatus = status;
  error.status = status >= 500 || status === 429 ? 502 : 400;
  return error;
}

function setInput(workflow, nodeId, key, value) {
  if (!workflow[nodeId]?.inputs) return;
  workflow[nodeId].inputs[key] = value;
}

function collectAssets(workflow, outputs) {
  const assets = [];

  for (const [nodeId, output] of Object.entries(outputs)) {
    const node = workflow[nodeId];
    if (!node || (node.class_type !== "SaveImage" && node.class_type !== "SaveVideo")) continue;

    const label = node.inputs?.filename_prefix || node._meta?.title || `Node ${nodeId}`;
    const groups = Object.values(output || {}).filter((value) => Array.isArray(value));

    for (const files of groups) {
      for (const file of files || []) {
        if (!file?.filename) continue;
        const params = new URLSearchParams({
          filename: file.filename,
          subfolder: file.subfolder || "",
          type: file.type || "output",
        });
        const kind = node.class_type === "SaveVideo" || isVideoFile(file.filename) ? "video" : "image";
        assets.push({
          nodeId,
          label,
          kind,
          filename: file.filename,
          url: `/api/view?${params.toString()}`,
          downloadUrl: `/api/view?${params.toString()}`,
        });
      }
    }
  }

  return assets;
}

function isVideoFile(filename = "") {
  return /\.(mp4|webm|mov|m4v|avi|mkv)$/i.test(filename);
}

/**
 * Uploads the references and submits the workflow, then returns immediately.
 * The render itself is watched by the client polling /api/talents/:id/status.
 */
async function submitComfyGeneration(apiKey, body) {
  const references = decodeImages(body.referenceImages, "reference");
  if (references.length !== REQUIRED_REFERENCES) {
    const error = new Error(`Please upload exactly ${REQUIRED_REFERENCES} reference images.`);
    error.status = 400;
    throw error;
  }

  const uploadedRefs = [];
  for (const file of references) {
    uploadedRefs.push(await uploadImage(file, apiKey));
  }

  let outfitRef = null;
  if (body.clientOutfitImage) {
    const [outfit] = decodeImages([body.clientOutfitImage], "client outfit");
    const uploadedOutfit = await uploadImage(outfit, apiKey);
    outfitRef = imageRef(uploadedOutfit);
    body.clientOutfit = {
      ...(body.clientOutfit || {}),
      name: outfitRef,
      uploaded: true,
    };
  }

  const payload = buildComfyUIPayload(workflowGraph, body);
  const workflow = payload.workflow;

  // The garments have to exist in THIS account's Comfy input folder; the
  // filenames the workflow ships with belong to its author's account.
  const wardrobeRefs = await uploadWardrobe(payload.wardrobe, apiKey);
  patchImageNodes(workflow, {
    refs: uploadedRefs.map(imageRef),
    outfit: outfitRef,
    wardrobe: wardrobeRefs,
  });

  const promptId = await submitWorkflow(workflow, apiKey);
  return { body, payload, workflow, referenceFiles: references, promptId };
}

function collectAudioAsset(outputs, saveNodeId) {
  const output = outputs[saveNodeId];
  if (!output) return null;
  const groups = Object.values(output).filter((value) => Array.isArray(value));
  for (const files of groups) {
    for (const file of files || []) {
      if (file?.filename) {
        return { filename: file.filename, subfolder: file.subfolder || "", type: file.type || "output" };
      }
    }
  }
  return null;
}

const VOICE_POLL_INTERVAL_MS = 2000;
const VOICE_MAX_WAIT_MS = 240000;

/** Aborts a wait as soon as the client hangs up, so a dead request stops polling. */
function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const error = new Error("Generation cancelled.");
  error.status = 499;
  throw error;
}

// ponytail: blocks the request until Comfy finishes; fine for a single fast
// audio job inside Vercel's 300s limit. If voice ever runs long, move it to the
// submit-then-poll pattern the talent path uses.
async function waitForCompletion(promptId, apiKey, signal) {
  const deadline = Date.now() + VOICE_MAX_WAIT_MS;
  for (;;) {
    throwIfAborted(signal);
    const job = await readJobState(promptId, apiKey);
    if (job.state === "failed") {
      const error = new Error(job.error || "Voice generation failed.");
      error.status = 502;
      throw error;
    }
    if (job.state !== "running") return job.outputs;
    if (Date.now() > deadline) {
      const error = new Error("Voice generation timed out. It may still finish in Comfy Cloud.");
      error.status = 504;
      throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, VOICE_POLL_INTERVAL_MS));
  }
}

async function runVoiceCloning(apiKey, script, audioFile, signal, trimDuration) {
  const startedAt = Date.now();
  const uploadedAudio = await uploadImage(audioFile, apiKey);
  const { workflow, saveAudioNodeId } = buildVoiceCloningPayload(voiceWorkflowGraph, {
    script,
    audioFilename: uploadedAudio.filename,
    trimDuration,
  });

  const promptId = await submitWorkflow(workflow, apiKey);
  const outputs = await waitForCompletion(promptId, apiKey, signal);
  const asset = collectAudioAsset(outputs, saveAudioNodeId);
  if (!asset) {
    throw new Error("Voice generation completed but no audio output was found.");
  }
  return { asset, promptId, startedAt, endedAt: Date.now() };
}

async function downloadComfyAsset(filename, subfolder, type, apiKey) {
  const params = new URLSearchParams({ filename, subfolder: subfolder || "", type: type || "output" });
  const response = await fetch(`${COMFYUI_ENDPOINT}/api/view?${params.toString()}`, {
    headers: { "X-API-Key": apiKey },
  });
  if (!response.ok) {
    throw comfyError(response.status, "", `asset download ${filename}`);
  }
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Stores one generated file and returns { url, downloadUrl }. Uses Vercel Blob
 * when a token is present, since a serverless filesystem is read-only outside
 * /tmp and resets between invocations; falls back to public/generated locally.
 *
 * downloadUrl is kept separate because <a download> is ignored for cross-origin
 * hrefs, so a Blob-hosted asset would open in a tab instead of saving. Blob's
 * downloadUrl sets Content-Disposition: attachment and forces a real download.
 */
async function storeTalentFile(talentId, filename, buffer, contentType) {
  if (!useBlobStorage()) {
    const talentDir = join(GENERATED_DIR, talentId);
    await mkdir(talentDir, { recursive: true });
    await writeFile(join(talentDir, filename), buffer);
    const localUrl = `/generated/${talentId}/${filename}`;
    return { url: localUrl, downloadUrl: localUrl };
  }

  const blob = await put(`talents/${talentId}/${filename}`, buffer, {
    access: "public",
    contentType,
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  return { url: blob.url, downloadUrl: blob.downloadUrl };
}

async function removeTalentFiles(talentId) {
  if (!useBlobStorage()) {
    await rm(join(GENERATED_DIR, talentId), { recursive: true, force: true });
    return;
  }
  const { blobs } = await blobList({ prefix: `talents/${talentId}/` });
  if (blobs.length) await blobDel(blobs.map((blob) => blob.url));
}

/**
 * True for exactly one caller per (talent, step), across every instance. Blob
 * refuses to create a pathname that already exists when allowOverwrite is
 * false; measured against the live store, 8 simultaneous writers to one path
 * produced exactly 1 winner, three runs out of three.
 */
async function claimTalentStep(talentId, step) {
  if (!useBlobStorage()) {
    const dir = join(GENERATED_DIR, talentId, "claims");
    await mkdir(dir, { recursive: true });
    try {
      await writeFile(join(dir, step), "", { flag: "wx" });
      return true;
    } catch (error) {
      if (error.code === "EEXIST") return false;
      throw error;
    }
  }

  try {
    await put(`talents/${talentId}/claims/${step}`, "1", {
      access: "public",
      contentType: "text/plain",
      addRandomSuffix: false,
      allowOverwrite: false,
    });
    return true;
  } catch (error) {
    if (/already exists/i.test(error?.message || "")) return false;
    throw error;
  }
}

/** Reads back a JSON file written by storeTalentFile, locally or from Blob. */
async function readTalentJson(url) {
  if (url.startsWith("/")) return JSON.parse(await readFile(join(PUBLIC_DIR, url), "utf8"));
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(`Could not read the stored workflow (${response.status}).`);
  return response.json();
}

function contentTypeFor(filename, kind) {
  return CONTENT_TYPES[extname(filename).toLowerCase()]
    ?? (kind === "video" ? "video/mp4" : "image/png");
}

async function persistTalentAssets(talentId, assets, referenceFiles, apiKey) {
  const assetMap = {};
  for (const asset of assets) {
    const mapping = TALENT_ASSET_NODES[String(asset.nodeId)];
    if (!mapping) continue;

    const query = new URL(asset.url, "http://internal").searchParams;
    const buffer = await downloadComfyAsset(
      query.get("filename"),
      query.get("subfolder"),
      query.get("type"),
      apiKey,
    );
    const ext = extname(asset.filename) || (asset.kind === "video" ? ".mp4" : ".png");
    const outFilename = `${mapping.base}${ext}`;
    const stored = await storeTalentFile(talentId, outFilename, buffer, contentTypeFor(outFilename, asset.kind));
    assetMap[mapping.key] = {
      nodeId: asset.nodeId,
      kind: asset.kind,
      url: stored.url,
      downloadUrl: stored.downloadUrl,
    };
  }

  const references = [];
  for (let index = 0; index < referenceFiles.length; index += 1) {
    const file = referenceFiles[index];
    if (!file) continue;
    const ext = extname(file.filename || "") || ".jpg";
    const outFilename = `ref-${index + 1}${ext}`;
    const storedRef = await storeTalentFile(talentId, outFilename, file.buffer, file.type || contentTypeFor(outFilename));
    references.push({ url: storedRef.url });
  }

  return { assetMap, references };
}

async function proxyComfyView(res, url, apiKey) {
  if (!apiKey) {
    sendJson(res, { error: "Set your ComfyUI Cloud API key first." }, 400);
    return;
  }

  const response = await fetch(`${COMFYUI_ENDPOINT}/api/view?${url.searchParams.toString()}`, {
    headers: { "X-API-Key": apiKey },
    redirect: "manual",
  });

  if (response.status === 302) {
    res.writeHead(302, { Location: response.headers.get("location") });
    res.end();
    return;
  }

  res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
  res.end(Buffer.from(await response.arrayBuffer()));
}

const workflowGraph = loadWorkflowGraph();
const voiceWorkflowGraph = loadVoiceWorkflowGraph();
const workflowSummary = getWorkflowSummary(workflowGraph);
const wardrobeGroups = [
  {
    id: "shirt",
    label: "Shirt",
    tone: "top only",
    items: [
      { id: "shirt-a", label: "Shirt A", imageUrl: "/assets/wardrobe/Shirt-A.png" },
      { id: "shirt-b", label: "Shirt B", imageUrl: "/assets/wardrobe/Shirt-B.png" },
      { id: "shirt-c", label: "Shirt C", imageUrl: "/assets/wardrobe/Shirt-C.png" },
      { id: "shirt-d", label: "Shirt D", imageUrl: "/assets/wardrobe/Shirt-D.png" },
    ],
  },
  {
    id: "pants",
    label: "Pants",
    tone: "bottom only",
    items: [
      { id: "pants-a", label: "Pants A", imageUrl: "/assets/wardrobe/Pants-A.png" },
      { id: "pants-b", label: "Pants B", imageUrl: "/assets/wardrobe/Pants-B.png" },
      { id: "pants-c", label: "Pants C", imageUrl: "/assets/wardrobe/Pants-C.png" },
      { id: "pants-d", label: "Pants D", imageUrl: "/assets/wardrobe/Pants-D.png" },
    ],
  },
  {
    id: "dress",
    label: "Dress",
    tone: "one piece",
    items: [
      { id: "dress-a", label: "Dress A", imageUrl: "/assets/wardrobe/Dress-A.png" },
      { id: "dress-b", label: "Dress B", imageUrl: "/assets/wardrobe/Dress-B.png" },
      { id: "dress-c", label: "Dress C", imageUrl: "/assets/wardrobe/Dress-C.png" },
      { id: "dress-d", label: "Dress D", imageUrl: "/assets/wardrobe/Dress-D.png" },
    ],
  },
];

// One short retry, not a ladder. The ladder existed to paper over stale reads
// from readUserWithVersion, which now confirms the end of the version list
// itself -- paying for that twice cost ~2.4s on every keyless request.
const API_KEY_RECHECK_DELAYS_MS = [500];

/**
 * Blob is not read-your-write consistent: a key saved a second ago can be
 * missing from the very next read, which made generation refuse with "set your
 * API key" right after the user set one. A missing key is therefore confirmed
 * with one delayed re-read before it is believed. Only the path that is about
 * to fail pays the delay.
 */
async function resolveApiKey(user) {
  if (user.comfyApiKey) return user.comfyApiKey;
  for (const delay of API_KEY_RECHECK_DELAYS_MS) {
    await new Promise((resolve) => setTimeout(resolve, delay));
    const fresh = await getUserById(user.id);
    if (fresh?.comfyApiKey) return fresh.comfyApiKey;
  }
  return null;
}

/**
 * Runs a Comfy call and, if the key is rejected, re-reads the account once and
 * retries with whatever key is newest.
 *
 * resolveApiKey believes any key it is handed, but a stale read can hand it a
 * key the user has since replaced. Rather than failing the user's generation on
 * a key they already fixed, confirm against storage before giving up.
 */
async function withFreshKeyRetry(user, apiKey, run) {
  try {
    return await run(apiKey);
  } catch (error) {
    if (!isKeyRejection(error?.comfyStatus)) throw error;
    const fresh = await getUserById(user.id);
    const newest = fresh?.comfyApiKey;
    if (!newest || newest === apiKey) throw error;
    console.warn("Comfy rejected the key in hand; retrying with the newest stored key.");
    return await run(newest);
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

    if (req.method === "GET" && url.pathname === "/api/health") {
      // storage says how this instance is configured, which is the difference
      // between a working deploy and one where every signup fails. On a
      // serverless host mode must be "blob": the filesystem fallback is for
      // local runs only and its writes fail with EROFS once deployed.
      // Booleans only, never the values.
      sendJson(res, {
        ok: true,
        service: "proxify-comfyui-workflow-studio",
        storage: {
          mode: useBlobStorage() ? "blob" : "filesystem",
          sessionSecret: Boolean(process.env.SESSION_SECRET),
          encryptionKey: isEncryptionConfigured(),
        },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/signup") {
      try {
        const body = await readJsonBody(req);
        const email = (body.email || "").trim();
        const password = body.password || "";
        if (!email || !email.includes("@")) {
          sendJson(res, { error: "Valid email is required." }, 400);
          return;
        }
        if (password.length < 8) {
          sendJson(res, { error: "Password must be at least 8 characters." }, 400);
          return;
        }
        const user = await createUser({ email, password });
        const cookie = createSessionCookie(req, user.id);
        sendJson(res, { user: publicUser(user) }, 200, { "Set-Cookie": cookie });
      } catch (error) {
        if (error.message === "EMAIL_TAKEN") {
          sendJson(res, { error: "An account with that email already exists." }, 409);
          return;
        }
        // A bare "Signup failed" hid a misconfigured deployment behind what
        // looked like a validation error, so name the cause when it is storage.
        console.error("Signup failed:", error);
        if (isStorageFailure(error)) {
          sendJson(res, { error: STORAGE_UNAVAILABLE }, 503);
          return;
        }
        sendJson(res, { error: "Signup failed" }, 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      const body = await readJsonBody(req);
      const email = (body.email || "").trim();
      const password = body.password || "";

      let user;
      try {
        user = await getUserByEmail(email);
      } catch (error) {
        // Without this the lookup's failure reached the sign-in box verbatim,
        // as "ENOENT ... mkdir '/var/task/data'" on a deployment with no store.
        console.error("Login lookup failed:", error);
        if (isStorageFailure(error)) {
          sendJson(res, { error: STORAGE_UNAVAILABLE }, 503);
          return;
        }
        throw error;
      }

      if (!user || !verifyPassword(password, user.passwordHash)) {
        sendJson(res, { error: "Invalid email or password." }, 401);
        return;
      }
      const cookie = createSessionCookie(req, user.id);
      sendJson(res, { user: publicUser(user) }, 200, { "Set-Cookie": cookie });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      const cookie = clearSessionCookie(req);
      sendJson(res, { ok: true }, 200, { "Set-Cookie": cookie });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/me") {
      const user = await getOptionalUser(req);
      if (!user) {
        sendJson(res, { user: null });
        return;
      }
      // Confirm a missing key, so the account badge never reads "No API key set
      // yet" off a stale record moments after the user saved one.
      const comfyApiKey = await resolveApiKey(user);
      sendJson(res, { user: publicUser({ ...user, comfyApiKey }) });
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/account/api-key") {
      const user = await requireAuth(req, res);
      if (!user) return;
      const body = await readJsonBody(req);
      const apiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";

      // Clearing the key needs no check; anything else is verified before it is
      // stored, so a bad key is caught here instead of mid-generation.
      let warning;
      if (apiKey) {
        const check = await verifyComfyKey(apiKey);
        if (!check.ok) {
          sendJson(res, { error: check.message }, 400);
          return;
        }
        warning = check.warning;
      }

      const updated = await updateApiKey(user.id, apiKey);
      sendJson(res, { user: publicUser(updated), warning });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/workflow") {
      const user = await getOptionalUser(req);
      sendJson(res, {
        summary: workflowSummary,
        workflow: workflowGraph,
        wardrobeGroups,
        hasApiKey: Boolean(user?.comfyApiKey),
        comfyuiEndpoint: COMFYUI_ENDPOINT,
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/intake") {
      const user = await getOptionalUser(req);
      sendJson(res, {
        workflow: workflowSummary,
        wardrobeGroups,
        hasApiKey: Boolean(user?.comfyApiKey),
        comfyuiEndpoint: COMFYUI_ENDPOINT,
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/workflow/render") {
      const user = await requireAuth(req, res);
      if (!user) return;
      try {
        const body = normalizeBody(await readJsonBody(req));
        const payload = buildComfyUIPayload(workflowGraph, body);

        sendJson(res, {
          client_id: body.client_id ?? randomUUID(),
          mode: body.mode ?? "character-sheet",
          intake: {
            references: Array.isArray(body.references) ? body.references : [],
            wardrobe: body.wardrobe ?? null,
            clientOutfit: body.clientOutfit ?? null,
          },
          hasApiKey: Boolean(await resolveApiKey(user)),
          activeNodeId: payload.activeNodeId,
          activeNodeTitle: payload.activeNodeTitle,
          comfyuiEndpoint: COMFYUI_ENDPOINT,
          prompt: payload.workflow,
          selectedPrompt: payload.selectedPrompt,
          selectedEditorialNodeId: payload.selectedEditorialNodeId,
          wardrobe: payload.wardrobe,
        });
      } catch (error) {
        sendJson(res, {
          error: "Invalid workflow payload",
          message: error instanceof Error ? error.message : "Unknown error",
        }, 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/workflow/run") {
      const user = await requireAuth(req, res);
      if (!user) return;
      try {
        const confirmedKey = await resolveApiKey(user);
        if (!confirmedKey) {
          sendJson(res, { error: "Set your ComfyUI Cloud API key from the account menu (top right) to generate." }, 400);
          return;
        }

        const normalized = normalizeBody(await readJsonBody(req));
        const result = await withFreshKeyRetry(user, confirmedKey, (key) =>
          submitComfyGeneration(key, normalized));

        sendJson(res, {
          promptId: result.promptId,
          mode: result.body.mode ?? "character-sheet",
          activeNodeId: result.payload.activeNodeId,
          activeNodeTitle: result.payload.activeNodeTitle,
          selectedEditorialNodeId: result.payload.selectedEditorialNodeId,
        });
      } catch (error) {
        sendJson(res, {
          error: "Workflow execution failed",
          message: error instanceof Error ? error.message : "Unknown error",
        }, error.status || 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/talents") {
      const user = await requireAuth(req, res);
      if (!user) return;
      try {
        const confirmedKey = await resolveApiKey(user);
        if (!confirmedKey) {
          sendJson(res, { error: "Set your ComfyUI Cloud API key from the account menu (top right) to generate." }, 400);
          return;
        }
        const apiKey = confirmedKey;

        const body = normalizeBody(await readJsonBody(req));
        const name = String(body.name || "").trim();
        if (!name) {
          sendJson(res, { error: "Talent name is required." }, 400);
          return;
        }

        // Voice first, when a sample was supplied: it is a short job, and doing
        // it here means the pending talent already carries its voice sample
        // while the character sheet renders. Blocking is safe inside Vercel's
        // 300s limit; the long character-sheet render stays submit-then-poll.
        const talentId = randomUUID();
        const usageStartedAt = Date.now();
        let voiceAssets = {};
        if (body.audio) {
          const voiceScript = String(body.voiceScript || "").trim();
          if (!voiceScript) {
            sendJson(res, { error: "Please write a voice script for the audio sample to say." }, 400);
            return;
          }
          const audioFile = decodeAudioFile(body.audio);
          const { asset } = await withFreshKeyRetry(user, apiKey, (key) =>
            runVoiceCloning(key, voiceScript, audioFile, undefined, body.voiceTrimDuration));
          const buffer = await downloadComfyAsset(asset.filename, asset.subfolder, asset.type, apiKey);
          const ext = extname(asset.filename).toLowerCase() || ".mp3";
          const stored = await storeTalentFile(
            talentId,
            `voice-sample${ext}`,
            buffer,
            CONTENT_TYPES[ext] || "audio/mpeg",
          );
          voiceAssets = { voiceSample: { url: stored.url } };
        }

        // Submit only. The render runs for 3-11 minutes, so the request returns
        // a pending talent and the client polls /api/talents/:id/status.
        const result = await withFreshKeyRetry(user, apiKey, (key) =>
          submitComfyGeneration(key, body));

        // The exact graph that was submitted, uploaded filenames included, so a
        // rate-limited render can be resubmitted from a later poll.
        const storedWorkflow = await storeTalentFile(
          talentId,
          "workflow.json",
          Buffer.from(JSON.stringify(result.workflow)),
          "application/json",
        );

        // References are stored now, while their bytes are still in hand; the
        // finalize step runs in a later request that no longer has them.
        const references = [];
        for (let index = 0; index < result.referenceFiles.length; index += 1) {
          const file = result.referenceFiles[index];
          const ext = extname(file.filename || "") || ".jpg";
          const storedRef = await storeTalentFile(talentId, `ref-${index + 1}${ext}`, file.buffer, file.type);
          references.push({ url: storedRef.url });
        }

        const talent = await addTalent({
          id: talentId,
          ownerId: user.id,
          name,
          status: "pending",
          // Person traits ride distinct keys: normalizeBody() coerces a plain
          // `height` to a Number for the workflow's image dimensions.
          height: String(body.traitHeight || "").trim(),
          eyes: String(body.traitEyes || "").trim(),
          hair: String(body.traitHair || "").trim(),
          wardrobe: result.payload.wardrobe,
          clientOutfitUsed: result.payload.wardrobe?.source === "client",
          promptId: result.promptId,
          workflowUrl: storedWorkflow.url,
          retries: 0,
          usageStartedAt,
          assets: voiceAssets,
          references,
        });

        sendJson(res, { talent });
      } catch (error) {
        sendJson(res, {
          error: "Talent generation failed",
          message: error instanceof Error ? error.message : "Unknown error",
        }, error.status || 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/generations/") && url.pathname.endsWith("/cancel")) {
      // Cancel by prompt id rather than an in-process AbortController: on
      // serverless the cancel request rarely lands on the instance that started
      // the job, so the only reliable handle is Comfy Cloud itself.
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = url.pathname.slice("/api/generations/".length, -"/cancel".length);
      const talent = await getTalent(id);
      if (!talent || talent.ownerId !== user.id) {
        sendJson(res, { ok: false, message: "No active generation found (it may have already finished)." }, 404);
        return;
      }

      if (user.comfyApiKey) await interruptComfyJob(talent.promptId || id, user.comfyApiKey);
      await updateTalent(talent.id, { status: "cancelled" });

      sendJson(res, { ok: true, promptId: talent.promptId || id });
      return;
    }

    if (req.method === "POST" && url.pathname.startsWith("/api/talents/") && url.pathname.endsWith("/voice")) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = url.pathname.slice("/api/talents/".length, -"/voice".length);
      const talent = await getTalent(id);
      if (!talent || talent.ownerId !== user.id) {
        sendJson(res, { error: "Not found" }, 404);
        return;
      }
      try {
        const confirmedKey = await resolveApiKey(user);
        if (!confirmedKey) {
          sendJson(res, { error: "Set your ComfyUI Cloud API key from the account menu (top right) to generate." }, 400);
          return;
        }

        const body = await readJsonBody(req);
        if (!body.audio) {
          sendJson(res, { error: "Please upload a voice sample audio file." }, 400);
          return;
        }
        const voiceScript = String(body.voiceScript || "").trim();
        if (!voiceScript) {
          sendJson(res, { error: "Please write a voice script for the audio sample to say." }, 400);
          return;
        }
        const audioFile = decodeAudioFile(body.audio);

        const { asset, startedAt, endedAt } = await withFreshKeyRetry(user, confirmedKey, (key) =>
          runVoiceCloning(key, voiceScript, audioFile, undefined, body.voiceTrimDuration));
        const buffer = await downloadComfyAsset(asset.filename, asset.subfolder, asset.type, confirmedKey);

        // Blob-backed, like every other talent asset: the local disk is
        // read-only on Vercel and wiped between requests.
        const ext = extname(asset.filename) || ".mp3";
        const stored = await storeTalentFile(id, `voice-sample${ext}`, buffer, CONTENT_TYPES[ext] || "audio/mpeg");
        await updateTalentAsset(id, "voiceSample", { url: stored.url });
        const usage = await estimateUsageUsd({ endpoint: COMFYUI_ENDPOINT, apiKey: confirmedKey, startedAt, endedAt });
        const current = await getTalent(id);
        const updated = await updateTalent(id, { usage: addUsage(current?.usage, usage) });
        sendJson(res, { talent: updated });
      } catch (error) {
        sendJson(res, {
          error: "Voice generation failed",
          message: error instanceof Error ? error.message : "Unknown error",
        }, error.status || 400);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/voice-preview") {
      const user = await requireAuth(req, res);
      if (!user) return;
      try {
        const confirmedKey = await resolveApiKey(user);
        if (!confirmedKey) {
          sendJson(res, { error: "Set your ComfyUI Cloud API key from the account menu (top right) to generate." }, 400);
          return;
        }

        // base64-in-JSON, like every other binary upload here: multipart bodies
        // over ~1.2 MB fail on Vercel and voice samples routinely exceed that.
        const body = await readJsonBody(req);
        const voiceScript = String(body.voiceScript || "").trim();
        if (!body.audio) {
          sendJson(res, { error: "Please upload a voice sample audio file." }, 400);
          return;
        }
        if (!voiceScript) {
          sendJson(res, { error: "Please write a voice script for the audio sample to say." }, 400);
          return;
        }
        const audioFile = decodeAudioFile(body.audio);

        const { asset } = await withFreshKeyRetry(user, confirmedKey, (key) =>
          runVoiceCloning(key, voiceScript, audioFile, undefined, body.voiceTrimDuration));
        const buffer = await downloadComfyAsset(asset.filename, asset.subfolder, asset.type, confirmedKey);
        const ext = extname(asset.filename).toLowerCase();
        const contentType = ext === ".wav" ? "audio/wav" : "audio/mpeg";
        res.writeHead(200, { "Content-Type": contentType, "Content-Length": buffer.length, "Cache-Control": "no-store" });
        res.end(buffer);
      } catch (error) {
        sendJson(res, {
          error: "Voice preview failed",
          message: error instanceof Error ? error.message : "Unknown error",
        }, error.status || 400);
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/talents") {
      const user = await requireAuth(req, res);
      if (!user) return;
      let talents = await listTalents();
      // Unowned talents are the cheap signal that adoption still has work to do.
      if (talents.some((talent) => !talent.ownerId)) {
        if (await adoptOrphanedTalents(talents)) talents = await listTalents();
      }
      const visible = talents.filter((talent) => talent.ownerId === user.id);
      sendJson(res, {
        talents: visible.map((talent) => ({
          id: talent.id,
          name: talent.name,
          createdAt: talent.createdAt,
          // Records written before status existed are finished work, not failures.
          status: talent.status ?? "ready",
          error: talent.error ?? null,
          missingAssets: talent.missingAssets ?? [],
          wardrobe: talent.wardrobe,
          coverUrl: talent.assets?.editorial1?.url ?? talent.assets?.characterDownload?.url ?? null,
        })),
      });
      return;
    }

    // Poll target for an in-flight render. On success it stores the outputs and
    // promotes the pending talent to ready, so the roster only ever shows
    // finished work.
    if (req.method === "GET" && url.pathname.startsWith("/api/talents/") && url.pathname.endsWith("/status")) {
      const user = await requireAuth(req, res);
      if (!user) return;
      try {
        const id = url.pathname.slice("/api/talents/".length, -"/status".length);
        const talent = await getTalent(id);
        if (!talent || talent.ownerId !== user.id) {
          sendJson(res, { error: "Not found" }, 404);
          return;
        }
        const apiKey = await resolveApiKey(user);
        if (!apiKey) {
          sendJson(res, { error: "Set your ComfyUI Cloud API key to check generation status." }, 400);
          return;
        }
        if (talent.status && talent.status !== "pending") {
          sendJson(res, { state: talent.status === "ready" ? "success" : talent.status, talent });
          return;
        }

        const job = await readJobState(talent.promptId, apiKey);
        if (job.state === "failed") {
          const retry = await retryRateLimited(talent, job, {
            updateTalent,
            claimStep: claimTalentStep,
            loadWorkflow: readTalentJson,
            submit: (workflow) => submitWorkflow(workflow, apiKey),
          });
          if (retry) {
            sendJson(res, retry);
            return;
          }
          const error = isRateLimitError(job.error) ? rateLimitFailure(talent.retries ?? 0) : job.error;
          const updated = await updateTalent(id, { status: "failed", error });
          sendJson(res, { state: "failed", error, talent: updated });
          return;
        }
        if (job.state === "running") {
          sendJson(res, { state: "running", status: job.status });
          return;
        }

        const assets = collectAssets(workflowGraph, job.outputs);
        const { assetMap } = await persistTalentAssets(id, assets, [], apiKey);

        // Anything that rendered is already stored and is work the user paid
        // for. Only a wholly empty render is a failure; a partial one is a
        // usable twin that says what it is missing, rather than five assets
        // hidden because one node did not finish.
        const expected = Object.values(TALENT_ASSET_NODES);
        const missing = expected.filter((mapping) => !assetMap[mapping.key]).map((m) => m.label);

        if (missing.length === expected.length) {
          const message = "The render finished but produced no images. That usually means a node "
            + "failed part-way through — generate this twin again.";
          const updated = await updateTalent(id, { status: "failed", error: message });
          sendJson(res, { state: "failed", error: message, talent: updated });
          return;
        }

        // Merge, never replace: a voice sample cloned at submit time already
        // lives in talent.assets and is not part of this render's outputs.
        // Twins submitted before this change have no usageStartedAt; their
        // createdAt is the same moment to within a few seconds.
        const startedAt = talent.usageStartedAt ?? Date.parse(talent.createdAt);
        const usage = await estimateUsageUsd({
          endpoint: COMFYUI_ENDPOINT,
          apiKey,
          startedAt,
          endedAt: cappedEnd(startedAt, Date.now()),
        });

        const updated = await updateTalent(id, {
          status: "ready",
          usage: addUsage(talent.usage, usage),
          missingAssets: missing,
          error: missing.length
            ? `This twin is missing its ${missing.join(", ")}. Everything else rendered and is `
              + "ready to use. Generate the twin again if you need the rest."
            : null,
          assets: { ...(talent.assets || {}), ...assetMap },
        });
        sendJson(res, { state: "success", talent: updated, missing });
      } catch (error) {
        sendJson(res, {
          error: "Status check failed",
          message: error instanceof Error ? error.message : "Unknown error",
        }, 502);
      }
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/talents/")) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = url.pathname.slice("/api/talents/".length);
      const talent = await getTalent(id);
      if (!talent || talent.ownerId !== user.id) {
        sendJson(res, { error: "Not found" }, 404);
        return;
      }
      sendJson(res, { talent });
      return;
    }

    if (req.method === "DELETE" && url.pathname.startsWith("/api/talents/")) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const id = url.pathname.slice("/api/talents/".length);
      const talent = await getTalent(id);
      if (!talent || talent.ownerId !== user.id) {
        sendJson(res, { error: "Not found" }, 404);
        return;
      }
      const removed = await deleteTalent(id);
      if (!removed) {
        sendJson(res, { error: "Not found" }, 404);
        return;
      }
      await removeTalentFiles(id);
      sendJson(res, { ok: true });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/view") {
      const user = await requireAuth(req, res);
      if (!user) return;
      await proxyComfyView(res, url, user.comfyApiKey);
      return;
    }

    if (req.method === "GET" && url.pathname.startsWith("/generated/")) {
      const user = await requireAuth(req, res);
      if (!user) return;
      const talentId = url.pathname.slice("/generated/".length).split("/")[0];
      const talent = await getTalent(talentId);
      if (!talent || talent.ownerId !== user.id) {
        sendJson(res, { error: "Not found" }, 404);
        return;
      }
      await serveStatic(res, url.pathname);
      return;
    }

    if (req.method === "GET") {
      await serveStatic(res, url.pathname);
      return;
    }

    sendJson(res, { error: "Method not allowed" }, 405);
  } catch (error) {
    // Honour a status the thrower set (readJsonBody tags bad bodies 400) so a
    // malformed request is not reported as a server fault.
    const status = error.status ?? 500;
    if (status < 500) {
      sendJson(res, { error: error.message || "Request failed" }, status);
      return;
    }
    // 5xx messages are internal: the login box was showing callers the server's
    // filesystem layout. Log the detail, tell the client only what it can act on.
    console.error(error);
    if (isStorageFailure(error)) {
      sendJson(res, { error: STORAGE_UNAVAILABLE }, 503);
      return;
    }
    sendJson(res, { error: "Something went wrong on the server. Please try again." }, status);
  }
});

/**
 * Adopts pre-auth talents into the earliest account. Runs lazily on the first
 * roster read rather than at boot: on serverless every cold start would
 * otherwise pay for a full talent listing plus writes.
 *
 * A talent pointing at an account that no longer exists counts as orphaned too,
 * otherwise deleting an account would strand its twins where nobody can see them.
 */
/**
 * Adopts talents that no account can see into the earliest account: those left
 * over from before login existed, and any whose owner no longer exists.
 *
 * Deliberately not memoised. An instance-level "already done" flag looked like
 * a cheap win but meant a warm instance would skip adoption forever, so a twin
 * orphaned after that instance's first check stayed invisible to everyone. The
 * caller passes the roster it has already loaded and only calls this when a
 * talent is actually unowned, so the steady state costs nothing extra.
 */
async function adoptOrphanedTalents(talents) {
  const users = await listUsers();
  if (!users.length) return false;

  const known = new Set(users.map((user) => user.id));
  const earliestUser = users[0];
  const orphans = talents.filter((talent) => !known.has(talent.ownerId));
  if (!orphans.length) return false;

  for (const talent of orphans) await updateTalentOwner(talent.id, earliestUser.id);
  return true;
}
assertStorageConfigured();

server.listen(PORT, () => {
  console.log(`ComfyUI workflow studio running on http://localhost:${PORT}`);
});
