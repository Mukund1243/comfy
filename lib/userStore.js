import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { get, list, put } from "@vercel/blob";
import { publicBlobUrl } from "./blobRecords.js";
import { hashPassword } from "./auth.js";
import { seal, open as unseal } from "./secretBox.js";

// Mirrors the one-record-per-blob layout used by talentStore, with one crucial
// difference: these records hold password hashes and each user's ComfyUI Cloud
// API key, so the body is sealed with lib/secretBox before it is written. The
// store has to stay public for the generated media it also holds, and the blob
// pathname is derived from the user id the client already knows, so the record
// is encrypted rather than relying on the URL being secret.
// Locally it stays a plain file so the app runs with no cloud dependency.
const USER_PREFIX = "users/";
const DATA_DIR = resolve("data");
const DATA_FILE = resolve(DATA_DIR, "users.json");

// Vercel connects a Blob store one of two ways: an explicit read-write token,
// or BLOB_STORE_ID plus the runtime OIDC token, which is what the dashboard
// wires up now. Accept either, or a connected store looks like no store at all
// and the app silently falls back to a filesystem it cannot write to.
const useBlob = () =>
  Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
const EMAIL_PREFIX = "users-by-email/";
const legacyUserPath = (id) => `${USER_PREFIX}${id}.json`;
const versionPath = (id, n) => `${USER_PREFIX}${id}/v${n}.json`;
const MAX_VERSIONS_PROBED = 100;
const emailPath = (email) => `${EMAIL_PREFIX}${createHash("sha256").update(email).digest("hex")}.json`;


let writeChain = Promise.resolve();

function withWriteLock(task) {
  const next = writeChain.then(task, task);
  writeChain = next.catch(() => {});
  return next;
}

async function ensureDataFile() {
  if (!existsSync(DATA_DIR)) await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(DATA_FILE)) await writeFile(DATA_FILE, "[]\n", "utf8");
}

async function readFileAll() {
  await ensureDataFile();
  try {
    return JSON.parse(await readFile(DATA_FILE, "utf8"));
  } catch {
    return [];
  }
}

async function writeFileAll(users) {
  const tmpFile = `${DATA_FILE}.tmp`;
  await writeFile(tmpFile, JSON.stringify(users, null, 2), "utf8");
  await rename(tmpFile, DATA_FILE);
}

/** downloadUrl bypasses the 60s CDN cache Blob pins onto public URLs. */
/**
 * The pointer is written once and never rewritten, so its URL is stable and can
 * be fetched directly. Deliberately no list(): listings here intermittently came
 * back empty for a blob that was demonstrably present, which failed the login of
 * a perfectly valid account.
 */
async function readEmailPointer(email) {
  const response = await fetch(publicBlobUrl(emailPath(email)), { cache: "no-store" });
  if (response.status === 404) return null;
  if (!response.ok) {
    // Anything other than "no such account" is the store failing. Returning
    // null here reported a rate-limited lookup as wrong credentials, which
    // logged valid users out instead of telling them to retry.
    throw Object.assign(new Error(`Vercel Blob: account lookup failed (${response.status})`), { status: 503 });
  }
  return unseal(await response.text());
}

/** Single-shot claim: fails if the pathname already exists. */
async function claimSealed(pathname, value) {
  await put(pathname, seal(value), {
    access: "public",
    contentType: "text/plain",
    addRandomSuffix: false,
    allowOverwrite: false,
  });
}

/**
 * Accounts are stored as numbered versions at fixed paths: users/<id>/v1.json,
 * v2.json and so on. Two Blob behaviours force this shape.
 *
 * Overwriting a path is not read-after-write safe, measured stale on two
 * separate stores, so setting an API key could still read as unset and refuse
 * to generate. Writing a new path each time is exact.
 *
 * Finding the newest with list() is also unsafe: under load listings came back
 * empty for accounts that existed, which is indistinguishable from "no such
 * account" and logged people out mid-session. Numbered paths are predictable,
 * so the newest is found by probing rather than listing.
 */
async function readSealedAt(pathname) {
  try {
    const result = await get(pathname, { access: "public", useCache: false });
    if (!result?.stream) return null;
    return unseal(await new Response(result.stream).text());
  } catch {
    return null; // not found
  }
}

/**
 * Highest existing version of an account, or null.
 *
 * Walking versions one at a time and stopping at the first gap was wrong: Blob
 * is not read-your-write consistent, so a version that exists can read as
 * missing for a second or two. A single transient miss at v4 returned v3, and
 * the caller then used an *older* record -- which, for an account whose API key
 * had just been corrected, meant generating with the previous, rejected key.
 *
 * Versions are contiguous by construction, so a miss below a version that does
 * exist is provably transient and says nothing about where the list ends. The
 * batch is probed in parallel (one round trip instead of N) and only the gap
 * above the highest hit can end the search, confirmed by a delayed re-probe.
 */
// Each probe is a Blob API call, and those count against the account's usage
// allowance. Most accounts hold one to three versions, so a small first window
// resolves them in a single round trip; only accounts that really have more pay
// for another. A window of 8 doubled the calls for the common case.
const VERSION_BATCH = 4;
// Versions probed past a gap before it is accepted as the end of the list.
const GAP_LOOKAHEAD = 2;
const SETTLE_RETRY_MS = 300;

/**
 * Highest version for which `readAt(n)` returns a value, or null.
 *
 * Exported so the contiguity rule can be tested directly: it is the part that
 * was wrong, and the failure it caused (an older API key being used) is silent.
 */
export async function newestVersion(readAt, { maxProbed = MAX_VERSIONS_PROBED, settleMs = SETTLE_RETRY_MS } = {}) {
  let found = null;
  let next = 1; // lowest version not yet resolved

  while (next <= maxProbed) {
    const size = Math.min(VERSION_BATCH, maxProbed - next + 1);
    const batch = await Promise.all(
      Array.from({ length: size }, (_, i) => readAt(next + i)),
    );

    // Only the highest hit matters; any miss below it is transient by contiguity.
    let highest = -1;
    for (let i = 0; i < batch.length; i += 1) if (batch[i]) highest = i;

    if (highest !== -1) {
      found = { value: batch[highest], version: next + highest };
      next = found.version + 1;
      // A batch full to its last slot may continue past it.
      if (highest === batch.length - 1) continue;
    }

    // A gap. It is only the end of the list if nothing exists beyond it, so look
    // a little further before accepting it -- a version that does exist past the
    // gap proves the gap was just a slow read, not the end.
    await new Promise((resolve) => setTimeout(resolve, settleMs));
    const ahead = await Promise.all(
      Array.from({ length: GAP_LOOKAHEAD + 1 }, (_, i) => readAt(next + i)),
    );
    let aheadHighest = -1;
    for (let i = 0; i < ahead.length; i += 1) if (ahead[i]) aheadHighest = i;
    if (aheadHighest === -1) break;

    found = { value: ahead[aheadHighest], version: next + aheadHighest };
    next = found.version + 1;
  }

  return found;
}

async function readUserWithVersion(id) {
  const found = await newestVersion((n) => readSealedAt(versionPath(id, n)));
  if (found) return { user: found.value, version: found.version };

  // Accounts written before versioning.
  const legacy = await readSealedAt(legacyUserPath(id));
  return legacy ? { user: legacy, version: 0 } : null;
}

/** Versions are never overwritten; if one is taken, move to the next. */
async function writeRecord(user, version) {
  const body = seal(user);
  for (let n = version; n < version + 5; n += 1) {
    try {
      await put(versionPath(user.id, n), body, {
        access: "public",
        contentType: "text/plain",
        addRandomSuffix: false,
        allowOverwrite: false,
      });
      return user;
    } catch (error) {
      if (!/already exists/i.test(error.message)) throw error;
    }
  }
  throw new Error("Could not write a new account version.");
}

async function listUsers() {
  if (!useBlob()) {
    const users = await readFileAll();
    return [...users].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }

  const { blobs } = await list({ prefix: USER_PREFIX });
  const ids = new Set(blobs.map((blob) => {
    const rest = blob.pathname.slice(USER_PREFIX.length);
    return rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest.replace(/\.json$/, "");
  }));
  const users = await Promise.all([...ids].map(async (id) => (await readUserWithVersion(id))?.user ?? null));
  return users
    .filter(Boolean)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

async function getUserById(id) {
  if (!useBlob()) {
    const users = await readFileAll();
    return users.find((user) => user.id === id) ?? null;
  }
  return (await readUserWithVersion(id))?.user ?? null;
}

/** Resolved through a sealed email -> id pointer so login never needs list(). */
async function getUserByEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (!useBlob()) {
    const users = await readFileAll();
    return users.find((user) => user.email === normalized) ?? null;
  }

  const pointer = await readEmailPointer(normalized);
  if (!pointer?.id) return null;
  return getUserById(pointer.id);
}

async function createUser({ email, password }) {
  const normalized = email.trim().toLowerCase();

  if (!useBlob()) {
    return withWriteLock(async () => {
      const users = await readFileAll();
      if (users.some((user) => user.email === normalized)) throw new Error("EMAIL_TAKEN");
      const user = buildUser(normalized, password);
      users.push(user);
      await writeFileAll(users);
      return user;
    });
  }

  // Claim the email with a non-overwriting write rather than a read-then-write.
  // A read cannot be trusted here: Blob edge-caches the 404 from the lookup that
  // happens moments earlier during this same signup, so a second signup for the
  // address could still see "not found". The conditional write is atomic and
  // also settles two simultaneous signups for the same email.
  const user = buildUser(normalized, password);
  try {
    await claimSealed(emailPath(normalized), { id: user.id });
  } catch (error) {
    if (/already exists/i.test(error.message)) throw new Error("EMAIL_TAKEN");
    throw error;
  }
  return writeRecord(user, 1);
}

function buildUser(email, password) {
  return {
    id: randomUUID(),
    email,
    passwordHash: hashPassword(password),
    comfyApiKey: null,
    createdAt: new Date().toISOString(),
  };
}

async function updateApiKey(id, apiKey) {
  const value = apiKey ? apiKey.trim() : null;

  if (!useBlob()) {
    return withWriteLock(async () => {
      const users = await readFileAll();
      const index = users.findIndex((item) => item.id === id);
      if (index === -1) return null;
      users[index] = { ...users[index], comfyApiKey: value };
      await writeFileAll(users);
      return users[index];
    });
  }

  const current = await readUserWithVersion(id);
  if (!current) return null;
  return writeRecord({ ...current.user, comfyApiKey: value }, current.version + 1);
}

export { listUsers, getUserById, getUserByEmail, createUser, updateApiKey, DATA_DIR };
