import { randomUUID } from "node:crypto";
import { del, list, put } from "@vercel/blob";

/**
 * Append-only records on Vercel Blob.
 *
 * Overwriting a pathname is not read-after-write safe: the CDN keeps serving
 * the previous body for up to a minute, and cacheControlMaxAge cannot turn that
 * off. Measured against the live store, rewriting one pathname and reading it
 * straight back returned stale content 3 times in 8, while writing to a brand
 * new pathname was exact 10 times out of 10 and visible to list() immediately.
 *
 * So each version of a record goes to its own pathname under a per-record
 * folder, reads take the newest version in that folder, and older versions are
 * pruned once the new one is safely written.
 */
const CONTENT_TYPE = "text/plain";

// Listings can lag a delete, handing back a version that is already gone. Keep
// a few behind the newest so there is always something live to fall back to.
const VERSIONS_KEPT = 3;

const recordDir = (prefix, id) => `${prefix}${id}/`;

/**
 * Public URL for a pathname, derived from the store id. Used for blobs written
 * exactly once, where the URL is stable and a direct fetch avoids list()
 * entirely.
 */
export function publicBlobUrl(pathname) {
  const storeId = process.env.BLOB_STORE_ID
    ?? `store_${(process.env.BLOB_READ_WRITE_TOKEN ?? "").split("_")[3] ?? ""}`;
  const host = storeId.replace(/^store_/, "").toLowerCase();
  if (!host) throw new Error("No Blob store id available.");
  return `https://${host}.public.blob.vercel-storage.com/${pathname}`;
}

/**
 * Listings occasionally come back empty for blobs that are present, which made
 * authenticated requests fail at random. Retry briefly before believing an
 * empty result; a genuinely empty folder costs two short waits.
 */
async function listWithRetry(prefix, { attempts = 3, waitMs = 250 } = {}) {
  let last = [];
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const { blobs } = await list({ prefix });
    if (blobs.length) return blobs;
    last = blobs;
    if (attempt < attempts) await new Promise((r) => setTimeout(r, waitMs * attempt));
  }
  return last;
}

/** Timestamp-prefixed so the newest version sorts last even if uploadedAt ties. */
const versionName = () => `${String(Date.now()).padStart(14, "0")}-${randomUUID().slice(0, 8)}`;

function isNewer(candidate, current) {
  if (!current) return true;
  const delta = new Date(candidate.uploadedAt) - new Date(current.uploadedAt);
  if (delta !== 0) return delta > 0;
  return candidate.pathname.localeCompare(current.pathname) > 0;
}

function newestFirst(blobs) {
  return [...blobs].sort((a, b) => (isNewer(a, b) ? -1 : 1));
}

async function fetchBlob(blob) {
  const response = await fetch(blob.downloadUrl || blob.url, { cache: "no-store" });
  if (!response.ok) return null;
  return response.text();
}

/** Writes a new version, then drops the ones it replaced. */
export async function writeVersion(prefix, id, body) {
  const dir = recordDir(prefix, id);
  const pathname = `${dir}${versionName()}`;
  const written = await put(pathname, body, {
    access: "public",
    contentType: CONTENT_TYPE,
    addRandomSuffix: false,
  });

  try {
    const { blobs } = await list({ prefix: dir });

    // Identify the version just written by the URL put() returned, never by
    // rebuilding its pathname. Matching on pathname meant that any disagreement
    // between what we asked for and what the listing reports classified the new
    // version as stale and deleted it, so the record vanished the instant it was
    // written. If the listing does not contain our URL it cannot be trusted to
    // tell ours apart from the rest, so nothing is pruned.
    if (!blobs.some((blob) => blob.url === written.url)) return;

    const stale = newestFirst(blobs).slice(VERSIONS_KEPT).filter((blob) => blob.url !== written.url);
    if (stale.length) await del(stale.map((blob) => blob.url));
  } catch (error) {
    // A failed prune only leaves an older version behind, which readVersion
    // ignores. Never fail the write over it.
    console.warn(`Could not prune old versions of ${dir}:`, error.message);
  }
}

/** Newest version of one record, or null. `legacyPath` reads pre-versioning data. */
export async function readVersion(prefix, id, { legacyPath } = {}) {
  const blobs = await listWithRetry(recordDir(prefix, id));

  // Walk newest to oldest rather than trusting the newest entry: a listing that
  // has not caught up with a delete points at a blob that 404s, and returning
  // null there logged the account straight back out.
  for (const blob of newestFirst(blobs)) {
    const body = await fetchBlob(blob);
    if (body !== null) return body;
  }

  if (!legacyPath) return null;
  const legacy = await list({ prefix: legacyPath });
  const match = legacy.blobs.find((blob) => blob.pathname === legacyPath);
  return match ? fetchBlob(match) : null;
}

/** Newest version of every record under `prefix`, plus any legacy flat files. */
export async function readAllVersions(prefix) {
  const { blobs } = await list({ prefix });
  const byId = new Map();

  for (const blob of blobs) {
    const rest = blob.pathname.slice(prefix.length);
    // "<id>/<version>" for versioned records, "<id>.json" for legacy ones.
    const id = rest.includes("/") ? rest.slice(0, rest.indexOf("/")) : rest.replace(/\.json$/, "");
    byId.set(id, [...(byId.get(id) ?? []), blob]);
  }

  // Same fallback as readVersion: the newest entry may already be deleted.
  return Promise.all([...byId.values()].map(async (versions) => {
    for (const blob of newestFirst(versions)) {
      const body = await fetchBlob(blob);
      if (body !== null) return body;
    }
    return null;
  }));
}

/** Removes every version of a record. */
export async function deleteVersions(prefix, id, { legacyPath } = {}) {
  const paths = [];
  const { blobs } = await list({ prefix: recordDir(prefix, id) });
  paths.push(...blobs.map((blob) => blob.url));

  if (legacyPath) {
    const legacy = await list({ prefix: legacyPath });
    paths.push(...legacy.blobs.filter((b) => b.pathname === legacyPath).map((b) => b.url));
  }

  if (paths.length) await del(paths);
  return paths.length > 0;
}
