// Images ride base64 inside a JSON body. Measured on this deployment: a JSON
// body carries 4 MB of incompressible data, while multipart of the same data
// dies at ~1.2 MB with an opaque 503. Base64 inflates by 4/3, so 2.2 MB of
// image bytes lands near 2.9 MB encoded, inside that ceiling with margin.
// Note: compressible filler survives far longer, so do not re-measure these
// limits with synthetic repeated bytes -- it will read far too optimistic.
// Each rung is tried in order until the whole batch fits the budget.
const UPLOAD_STEPS = [
  { edge: 2048, quality: 0.9 },
  { edge: 1536, quality: 0.85 },
  { edge: 1280, quality: 0.8 },
  { edge: 1024, quality: 0.72 },
  { edge: 832, quality: 0.65 },
];

export const MAX_TOTAL_UPLOAD_BYTES = 2.2 * 1024 * 1024;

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

/** Steps down through UPLOAD_STEPS until the whole batch fits the budget. */
export async function prepareUploads(files) {
  let prepared = null;

  for (const step of UPLOAD_STEPS) {
    prepared = await Promise.all(files.map((file) => shrinkImage(file, step.edge, step.quality)));
    if (totalBytes(prepared) <= MAX_TOTAL_UPLOAD_BYTES) return prepared;
  }

  const mb = (totalBytes(prepared) / 1024 / 1024).toFixed(1);
  throw new Error(
    `Images still total ${mb} MB after compression, over the ${Math.round(MAX_TOTAL_UPLOAD_BYTES / 1024 / 1024 * 10) / 10} MB upload limit. Try simpler or smaller images.`,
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
export async function encodeForUpload(files) {
  const prepared = await prepareUploads(files);
  return Promise.all(prepared.map(toBase64Image));
}
