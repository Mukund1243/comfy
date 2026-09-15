export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[char]));
}

export function formatFileSize(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

let toastTimer = null;
export function showToast(message, isError = false) {
  const toast = document.getElementById("toast");
  const msg = document.getElementById("toastMsg");
  if (!toast || !msg) return;
  msg.textContent = message;
  // The icon was a hardcoded green tick, so a failure read as a success at a
  // glance -- a red-bordered "rejected your API key" toast with a check on it.
  const icon = document.getElementById("toastIcon");
  const use = document.getElementById("toastIconUse");
  if (icon && use) {
    icon.style.color = isError ? "var(--rose)" : "var(--mint)";
    use.setAttribute("href", isError ? "#i-x" : "#i-check");
  }
  toast.classList.toggle("bad", Boolean(isError));
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 3200);
}

/**
 * How a twin should read in the roster and on its profile.
 *
 * Everything used to render as a mint "Saved" pill, so a failed twin looked
 * finished and the stored reason was never shown anywhere. Keyed on status
 * first: a partial twin is ready and carries an explanatory `error`, so a bare
 * "has an error string" test would mislabel it.
 */
export function talentState(talent) {
  if (talent.status === "pending") return { cls: "amber", label: "Generating", spin: true };
  if (talent.status === "failed") return { cls: "rose", label: "Failed" };
  if (talent.status === "cancelled") return { cls: "gray", label: "Cancelled" };
  if (talent.missingAssets?.length) return { cls: "amber", label: "Partial" };
  return { cls: "mint", label: "Saved" };
}
