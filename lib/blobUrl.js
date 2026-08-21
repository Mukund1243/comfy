/**
 * Builds the public URL for a blob pathname without a list() or head() lookup.
 *
 * Both are eventually consistent: a record written on one instance may not be
 * visible to a listing on the next request, which showed up as a fresh signup
 * failing to log in and as a new talent briefly missing its cover image.
 * With addRandomSuffix disabled the URL is fully determined by the store id
 * (carried in the read-write token) and the pathname, so a direct GET is
 * strongly consistent.
 *
 * The ?download=1 suffix is the same form Blob returns as downloadUrl. It sets
 * Content-Disposition and, importantly here, bypasses the 60s CDN cache that
 * Blob pins onto public URLs and that cacheControlMaxAge cannot turn off.
 */
export function blobUrl(pathname) {
  const token = process.env.BLOB_READ_WRITE_TOKEN;
  if (!token) throw new Error("BLOB_READ_WRITE_TOKEN is not set.");
  const storeId = token.split("_")[3];
  if (!storeId) throw new Error("BLOB_READ_WRITE_TOKEN is malformed.");
  return `https://${storeId.toLowerCase()}.public.blob.vercel-storage.com/${pathname}?download=1`;
}
