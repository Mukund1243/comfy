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
const userPath = (id) => `${USER_PREFIX}${id}.json`;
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
 * One deterministic blob per account, read back through the Blob API with the
 * cache off. The previous layout kept numbered versions and found the newest
 * with list(), but a listing that came back empty under load was
 * indistinguishable from "no such account", so authenticated requests answered
 * 401 and users were thrown out mid-session. A fixed path needs no listing at
 * all, and useCache:false reads origin so an update is visible immediately.
 */
async function writeRecord(user) {
  await put(userPath(user.id), seal(user), {
    access: "public",
    contentType: "text/plain",
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  return user;
}

async function listUsers() {
  if (!useBlob()) {
    const users = await readFileAll();
    return [...users].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }

  const { blobs } = await list({ prefix: USER_PREFIX });
  const bodies = await Promise.all(blobs.map(async (blob) => {
    const r = await fetch(blob.downloadUrl || blob.url, { cache: "no-store" });
    return r.ok ? unseal(await r.text()) : null;
  }));
  const users = bodies;
  return users
    .filter(Boolean)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

async function getUserById(id) {
  if (!useBlob()) {
    const users = await readFileAll();
    return users.find((user) => user.id === id) ?? null;
  }
  const result = await get(userPath(id), { access: "public", useCache: false });
  if (!result?.stream) return null;
  return unseal(await new Response(result.stream).text());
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
  return writeRecord(user);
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

  const current = await getUserById(id);
  if (!current) return null;
  return writeRecord({ ...current, comfyApiKey: value });
}

export { listUsers, getUserById, getUserByEmail, createUser, updateApiKey, DATA_DIR };
