// Images ride base64 inside a JSON body. Measured on this deployment: a JSON
// body carries 4 MB of incompressible data, while multipart of the same data
// dies at ~1.2 MB with an opaque 503. Base64 inflates by 4/3, so 3.0 MB of
// raw bytes lands near 4.0 MB encoded, inside that ceiling with margin.
// Note: compressible filler survives far longer, so do not re-measure these
// limits with synthetic repeated bytes -- it will read far too optimistic.
// Each rung is tried in order until the whole batch fits the budget.
// Intermediate rungs matter more than they look: a 60s voice sample takes 1.8 MB
// of the pool, and with a coarse ladder the photos missed 1536 by a little and
// fell all the way to 1280, losing far more detail than the budget required.
const UPLOAD_STEPS = [
  { edge: 2048, quality: 0.9 },
  { edge: 1792, quality: 0.87 },
  { edge: 1536, quality: 0.85 },
  { edge: 1408, quality: 0.83 },
  { edge: 1280, quality: 0.8 },
  { edge: 1152, quality: 0.76 },
  { edge: 1024, quality: 0.72 },
  { edge: 832, quality: 0.65 },
];

// Pooled across photos AND the voice sample -- prepareUploads subtracts the
// audio first. A 60s reference clip is 1.8 MB of that pool on its own, so the
// budget has to be the real ceiling rather than the old images-only figure.
export const MAX_TOTAL_UPLOAD_BYTES = 3.0 * 1024 * 1024;

async function shrinkImage(file, maxEdge, quality) {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", quality));
  if (!blob) throw new Error(`Could not process ${file.name}`);

  return new File([blob], `${file.name.replace(/\.[^.]+$/, "")}.jpg`, { type: "image/jpeg" });
}

export function totalBytes(files) {
  return files.reduce((sum, file) => sum + (file?.size || 0), 0);
}

/**
 * Steps down through UPLOAD_STEPS until the whole batch fits the budget.
 *
 * `reservedBytes` is anything else riding in the same request -- in practice the
 * voice sample, which cannot go through this ladder without being corrupted.
 * Budgeting images alone let the total exceed Vercel's body limit and answered
 * 413, so the reservation is what keeps one enforced total rather than two
 * independent ones.
 */
export async function prepareUploads(files, reservedBytes = 0) {
  const budget = MAX_TOTAL_UPLOAD_BYTES - reservedBytes;
  let prepared = null;

  for (const step of UPLOAD_STEPS) {
    prepared = await Promise.all(files.map((file) => shrinkImage(file, step.edge, step.quality)));
    if (totalBytes(prepared) <= budget) return prepared;
  }

  const mb = (n) => (n / 1024 / 1024).toFixed(1);
  const alsoAudio = reservedBytes > 0 ? ` plus a ${mb(reservedBytes)} MB voice sample` : "";
  throw new Error(
    `Images total ${mb(totalBytes(prepared))} MB after compression${alsoAudio}, over the `
    + `${mb(MAX_TOTAL_UPLOAD_BYTES)} MB upload limit. Try simpler or smaller images`
    + `${reservedBytes > 0 ? ", or a shorter voice sample" : ""}.`,
  );
}

/** Reads a File as bare base64, without the data: URL prefix. */
export function toBase64Image(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error(`Could not read ${file.name}`));
    reader.onload = () => {
      const result = String(reader.result);
      const comma = result.indexOf(",");
      resolve({
        name: file.name,
        type: file.type || "image/jpeg",
        data: comma === -1 ? result : result.slice(comma + 1),
      });
    };
    reader.readAsDataURL(file);
  });
}

/** Downscales, then encodes, a batch of files ready for the JSON body. */
export async function encodeForUpload(files, reservedBytes = 0) {
  const prepared = await prepareUploads(files, reservedBytes);
  return Promise.all(prepared.map(toBase64Image));
}
