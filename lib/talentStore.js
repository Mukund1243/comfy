import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { del, list, put } from "@vercel/blob";
import { blobUrl } from "./blobUrl.js";

// Serverless filesystems are read-only outside /tmp and reset between
// invocations, so on Vercel each talent is its own Blob object and the roster
// is derived from listing them. One record per blob deliberately avoids a
// shared talents.json: overwriting a single hot path repeatedly returned stale
// reads in testing, and a read-modify-write on it would silently lose records
// whenever two generations finish close together.
// Locally it stays a plain file so the app runs with no cloud dependency.
const RECORD_PREFIX = "records/";
const DATA_DIR = resolve("data");
const DATA_FILE = resolve(DATA_DIR, "talents.json");

const useBlob = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN);
const recordPath = (id) => `${RECORD_PREFIX}${id}.json`;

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

async function writeFileAll(talents) {
  const tmpFile = `${DATA_FILE}.tmp`;
  await writeFile(tmpFile, JSON.stringify(talents, null, 2), "utf8");
  await rename(tmpFile, DATA_FILE);
}

/** downloadUrl bypasses the 60s CDN cache Blob pins onto public URLs. */
async function fetchRecord(blob) {
  const response = await fetch(blob.downloadUrl || blob.url, { cache: "no-store" });
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

async function writeRecord(talent) {
  await put(recordPath(talent.id), JSON.stringify(talent), {
    access: "public",
    contentType: "application/json",
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  return talent;
}

async function listTalents() {
  if (!useBlob()) {
    const talents = await readFileAll();
    return [...talents].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  const { blobs } = await list({ prefix: RECORD_PREFIX });
  const records = await Promise.all(blobs.map(fetchRecord));
  return records
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function getTalent(id) {
  if (!useBlob()) {
    const talents = await readFileAll();
    return talents.find((talent) => talent.id === id) ?? null;
  }

  // Direct URL rather than head(): a talent written on another instance is not
  // reliably visible to a metadata lookup yet, which briefly hid new covers.
  try {
    const response = await fetch(blobUrl(recordPath(id)), { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

async function addTalent(record) {
  const talent = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    ...record,
  };

  if (!useBlob()) {
    return withWriteLock(async () => {
      const talents = await readFileAll();
      talents.push(talent);
      await writeFileAll(talents);
      return talent;
    });
  }

  return writeRecord(talent);
}

/** Merges fields into an existing record; used to finalize a pending generation. */
async function updateTalent(id, patch) {
  if (!useBlob()) {
    return withWriteLock(async () => {
      const talents = await readFileAll();
      const index = talents.findIndex((talent) => talent.id === id);
      if (index === -1) return null;
      talents[index] = { ...talents[index], ...patch };
      await writeFileAll(talents);
      return talents[index];
    });
  }

  const current = await getTalent(id);
  if (!current) return null;
  return writeRecord({ ...current, ...patch });
}

async function deleteTalent(id) {
  if (!useBlob()) {
    return withWriteLock(async () => {
      const talents = await readFileAll();
      const index = talents.findIndex((talent) => talent.id === id);
      if (index === -1) return false;
      talents.splice(index, 1);
      await writeFileAll(talents);
      return true;
    });
  }

  const existing = await getTalent(id);
  if (!existing) return false;
  await del(recordPath(id));
  return true;
}

/** Reassigns a talent to an owner; used to adopt pre-auth records. */
async function updateTalentOwner(id, ownerId) {
  if (!useBlob()) {
    return withWriteLock(async () => {
      const talents = await readFileAll();
      const talent = talents.find((item) => item.id === id);
      if (!talent) return false;
      talent.ownerId = ownerId;
      await writeFileAll(talents);
      return true;
    });
  }

  const current = await getTalent(id);
  if (!current) return false;
  await writeRecord({ ...current, ownerId });
  return true;
}

export { listTalents, getTalent, addTalent, updateTalent, updateTalentOwner, deleteTalent, DATA_DIR };
