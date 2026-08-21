import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { list, put } from "@vercel/blob";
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

const useBlob = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const userPath = (id) => `${USER_PREFIX}${id}.json`;
const blobUserId = (pathname) => pathname.slice(USER_PREFIX.length, -".json".length);

/** id -> blob URL, warmed by list()/put() so getUserById can skip a listing. */
const recordUrls = new Map();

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
async function readRecord(blobOrUrl) {
  try {
    const url = typeof blobOrUrl === "string"
      ? blobOrUrl
      : blobOrUrl.downloadUrl || blobOrUrl.url;
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) return null;
    return unseal(await response.text());
  } catch {
    return null;
  }
}

async function writeRecord(user) {
  const blob = await put(userPath(user.id), seal(user), {
    access: "public",
    contentType: "text/plain",
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  recordUrls.set(user.id, blob.downloadUrl || blob.url);
  return user;
}

async function listUsers() {
  if (!useBlob()) {
    const users = await readFileAll();
    return [...users].sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
  }

  const { blobs } = await list({ prefix: USER_PREFIX });
  for (const blob of blobs) recordUrls.set(blobUserId(blob.pathname), blob.downloadUrl || blob.url);
  const users = await Promise.all(blobs.map((blob) => readRecord(blob)));
  return users
    .filter(Boolean)
    .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt));
}

async function getUserById(id) {
  if (!useBlob()) {
    const users = await readFileAll();
    return users.find((user) => user.id === id) ?? null;
  }
  const cached = recordUrls.get(id);
  if (cached) {
    const user = await readRecord(cached);
    if (user) return user;
  }

  // list() is the only way back to a blob URL after a cold start, since public
  // URLs carry a store-assigned host that pathname alone does not give us.
  const { blobs } = await list({ prefix: userPath(id) });
  const match = blobs.find((blob) => blob.pathname === userPath(id));
  if (!match) return null;
  recordUrls.set(id, match.downloadUrl || match.url);
  return readRecord(match);
}

/**
 * ponytail: linear scan over every user record. Only login and signup hit this
 * path, and getUserById (the per-request hot path) is a direct O(1) read. Add
 * an email -> id pointer blob if the account count ever grows past a handful.
 */
async function getUserByEmail(email) {
  const normalized = email.trim().toLowerCase();
  if (!useBlob()) {
    const users = await readFileAll();
    return users.find((user) => user.email === normalized) ?? null;
  }

  const users = await listUsers();
  return users.find((user) => user.email === normalized) ?? null;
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

  if (await getUserByEmail(normalized)) throw new Error("EMAIL_TAKEN");
  return writeRecord(buildUser(normalized, password));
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
