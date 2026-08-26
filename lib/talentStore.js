import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { deleteVersions, readAllVersions, readVersion, writeVersion } from "./blobRecords.js";

// Serverless filesystems are read-only outside /tmp and reset between
// invocations, so on Vercel each talent is its own Blob record rather than a
// shared talents.json, which would lose writes whenever two generations
// finished close together. Versioning and read-after-write consistency are
// handled by lib/blobRecords.
// Locally it stays a plain file so the app runs with no cloud dependency.
const RECORD_PREFIX = "records/";
const DATA_DIR = resolve("data");
const DATA_FILE = resolve(DATA_DIR, "talents.json");

// Vercel connects a Blob store one of two ways: an explicit read-write token,
// or BLOB_STORE_ID plus the runtime OIDC token, which is what the dashboard
// wires up now. Accept either, or a connected store looks like no store at all
// and the app silently falls back to a filesystem it cannot write to.
const useBlob = () =>
  Boolean(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);
/** Pre-versioning layout, still read so existing talents survive the change. */
const legacyPath = (id) => `${RECORD_PREFIX}${id}.json`;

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

async function writeRecord(talent) {
  await writeVersion(RECORD_PREFIX, talent.id, JSON.stringify(talent));
  return talent;
}

async function listTalents() {
  if (!useBlob()) {
    const talents = await readFileAll();
    return [...talents].sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  const bodies = await readAllVersions(RECORD_PREFIX);
  const records = bodies.map((body) => {
    try {
      return body ? JSON.parse(body) : null;
    } catch {
      return null;
    }
  });
  return records
    .filter(Boolean)
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function getTalent(id) {
  if (!useBlob()) {
    const talents = await readFileAll();
    return talents.find((talent) => talent.id === id) ?? null;
  }

  try {
    const body = await readVersion(RECORD_PREFIX, id, { legacyPath: legacyPath(id) });
    return body ? JSON.parse(body) : null;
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
  await deleteVersions(RECORD_PREFIX, id, { legacyPath: legacyPath(id) });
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

/** Attaches or replaces one named asset (e.g. a voice sample) on a talent. */
async function updateTalentAsset(id, key, value) {
  if (!useBlob()) {
    return withWriteLock(async () => {
      const talents = await readFileAll();
      const talent = talents.find((item) => item.id === id);
      if (!talent) return null;
      talent.assets = { ...(talent.assets || {}), [key]: value };
      await writeFileAll(talents);
      return talent;
    });
  }

  const current = await getTalent(id);
  if (!current) return null;
  const updated = { ...current, assets: { ...(current.assets || {}), [key]: value } };
  await writeRecord(updated);
  return updated;
}

export { listTalents, getTalent, addTalent, updateTalent, updateTalentOwner, updateTalentAsset, deleteTalent, DATA_DIR };
