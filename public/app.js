const state = {
  workflowSummary: null,
  wardrobeGroups: [],
  workflowMode: "character-sheet",
  wardrobeMode: "shirt-pants",
  wardrobeSource: "wardrobe",
  selectedShirtId: "shirt-a",
  selectedPantsId: "pants-a",
  selectedDressId: "dress-a",
  selectedEditorialKey: "editorial-1",
  seed: 135,
  width: 2752,
  height: 1536,
  references: Array.from({ length: 4 }, () => null),
  clientOutfit: null,
  payload: null,
  clientId: crypto.randomUUID(),
  latestOutputs: [],
};

const EDITORIAL_SOURCES = [
  { key: "editorial-1", label: "Editorial 1", nodeId: "418", subtitle: "Primary editorial frame" },
  { key: "editorial-2", label: "Editorial 2", nodeId: "419", subtitle: "Alternate editorial frame" },
  { key: "editorial-3", label: "Editorial 3", nodeId: "420", subtitle: "Alternate editorial frame" },
];

const REFERENCE_COUNT = 4;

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
const MAX_TOTAL_UPLOAD_BYTES = 2.2 * 1024 * 1024;

const POLL_INTERVAL_MS = 5000;
const MAX_WAIT_MS = 20 * 60 * 1000;

const referenceGrid = document.getElementById("referenceGrid");
const wardrobeModes = document.getElementById("wardrobeModes");
const wardrobeGroupsHost = document.getElementById("wardrobeGroups");
const wardrobeUploadHost = document.getElementById("wardrobeUpload");
const fileInputPool = document.getElementById("fileInputPool");
const promptInput = document.getElementById("promptInput");
const payloadPreview = document.getElementById("payloadPreview");
const activeNodeLabel = document.getElementById("activeNodeLabel");
const workflowLabel = document.getElementById("workflowLabel");
const modeLabel = document.getElementById("modeLabel");
const selectionHint = document.getElementById("selectionHint");
const clientOutfitToggleBtn = document.getElementById("clientOutfitToggleBtn");
const generateCharacterBtn = document.getElementById("generateCharacterBtn");
const keyStatus = document.getElementById("keyStatus");
const toast = document.getElementById("toast");
const steps = Array.from(document.querySelectorAll("#steps li"));

const fileInputs = [];

const referenceMeta = [
  { title: "Reference 1", subtitle: "Primary face" },
  { title: "Reference 2", subtitle: "Angle / hair" },
  { title: "Reference 3", subtitle: "Body / pose" },
  { title: "Reference 4", subtitle: "Body pose from behind" },
];

const WARDROBE_MODE_META = [
  { key: "shirt", label: "Shirt" },
  { key: "pants", label: "Pants" },
  { key: "shirt-pants", label: "Shirt + Pants" },
  { key: "dress", label: "Dress" },
];

const WARDROBE_SELECTION_BY_MODE = {
  shirt: ["shirt"],
  pants: ["pants"],
  "shirt-pants": ["shirt", "pants"],
  dress: ["dress"],
};

mountHiddenInputs();
await init().catch((error) => {
  keyStatus.textContent = "Comfy Cloud unavailable";
  keyStatus.classList.add("bad");
  showToast(error instanceof Error ? error.message : "Failed to initialize workflow studio", true);
});

async function init() {
  const response = await fetch("/api/intake");
  const data = await readJsonResponse(response, "Failed to load intake");

  state.workflowSummary = data.workflow ?? null;
  state.wardrobeGroups = data.wardrobeGroups ?? [];

  keyStatus.textContent = data.hasApiKey ? "Comfy Cloud key connected" : "Missing Comfy Cloud key";
  keyStatus.classList.add(data.hasApiKey ? "ok" : "bad");

  if (state.workflowSummary?.modes?.length) {
    state.workflowMode = state.workflowSummary.modes[0].key || state.workflowMode;
    promptInput.value = state.workflowSummary.modes[0].prompt || "";
  }

  renderReferenceUploads();
  renderWardrobeModes();
  renderWardrobeGroups();
  renderClientOutfitUpload();
  bindUploads();
  updateSelectionLabels();
  try {
    await refreshPayload();
  } catch {
    // Keep the UI alive even when the preview endpoint is temporarily unavailable.
  }
}

function bindUploads() {
  fileInputs.forEach((input, index) => {
    input.addEventListener("change", () => {
      syncReferenceSlot(index, input.files?.[0] ?? null);
      renderReferenceUploads();
      void refreshPayload().catch(() => {});
    });
  });
}

function syncReferenceSlot(index, file) {
  const previous = state.references[index];
  if (previous?.previewUrl) {
    URL.revokeObjectURL(previous.previewUrl);
  }

  state.references[index] = file
    ? {
        file,
        name: file.name,
        sizeLabel: formatFileSize(file.size),
        previewUrl: URL.createObjectURL(file),
      }
    : null;
}

function syncClientOutfit(file) {
  const previous = state.clientOutfit;
  if (previous?.previewUrl) {
    URL.revokeObjectURL(previous.previewUrl);
  }

  state.clientOutfit = file
    ? {
        file,
        name: file.name,
        sizeLabel: formatFileSize(file.size),
        previewUrl: URL.createObjectURL(file),
      }
    : null;
}

function renderReferenceUploads() {
  referenceGrid.innerHTML = "";

  for (let index = 0; index < 4; index += 1) {
    const input = fileInputs[index];
    const slot = state.references[index];
    referenceGrid.appendChild(
      createPreviewCard({
        slot,
        title: referenceMeta[index].title,
        subtitle: referenceMeta[index].subtitle,
        onPick: () => input.click(),
        kind: "reference",
      }),
    );
  }
}

function renderWardrobeModes() {
  wardrobeModes.innerHTML = "";

  const bar = document.createElement("div");
  bar.className = "mode-bar";

  for (const mode of WARDROBE_MODE_META) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `mode-chip ${state.wardrobeMode === mode.key ? "active" : ""}`;
    button.disabled = state.wardrobeSource === "client" && Boolean(state.clientOutfit);
    button.textContent = mode.label;
    button.addEventListener("click", () => {
      if (button.disabled) return;
      state.wardrobeMode = mode.key;
      state.wardrobeSource = "wardrobe";
      renderWardrobeModes();
      renderWardrobeGroups();
      renderClientOutfitUpload();
      void refreshPayload().catch(() => {});
    });
    bar.appendChild(button);
  }

  wardrobeModes.appendChild(bar);
}

function renderWardrobeGroups() {
  wardrobeGroupsHost.innerHTML = "";

  if (state.wardrobeMode === "shirt-pants") {
    wardrobeGroupsHost.appendChild(renderWardrobeGroup("shirt", "Shirt", "top only", state.selectedShirtId));
    wardrobeGroupsHost.appendChild(renderWardrobeGroup("pants", "Pants", "bottom only", state.selectedPantsId));
    return;
  }

  if (state.wardrobeMode === "shirt") {
    wardrobeGroupsHost.appendChild(renderWardrobeGroup("shirt", "Shirt", "top only", state.selectedShirtId));
    return;
  }

  if (state.wardrobeMode === "pants") {
    wardrobeGroupsHost.appendChild(renderWardrobeGroup("pants", "Pants", "bottom only", state.selectedPantsId));
    return;
  }

  if (state.wardrobeMode === "dress") {
    wardrobeGroupsHost.appendChild(renderWardrobeGroup("dress", "Dress", "one piece", state.selectedDressId));
  }
}

function renderWardrobeGroup(groupId, label, tone, selectedItemId) {
  const group = state.wardrobeGroups.find((entry) => entry.id === groupId) || { items: [] };
  const section = document.createElement("section");
  section.className = "wardrobe-group";

  section.innerHTML = `
    <div class="section-title">
      <span class="section-badge">02</span>
      <div>
        <h2>${escapeHtml(label)}</h2>
        <p>${escapeHtml(tone)}</p>
      </div>
    </div>
  `;

  const items = document.createElement("div");
  items.className = "wardrobe-items";

  for (const item of group.items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `wardrobe-card ${state.wardrobeSource === "wardrobe" && selectedItemId === item.id ? "active" : ""}`;
    button.disabled = state.wardrobeSource === "client" && Boolean(state.clientOutfit);
    button.innerHTML = `
      <div class="wardrobe-art">
        <img src="${item.imageUrl}" alt="${escapeHtml(item.label)}" />
      </div>
      <div class="wardrobe-meta">
        <strong>${escapeHtml(item.label)}</strong>
        <span>${escapeHtml(item.tone || tone)}</span>
      </div>
    `;

    const img = button.querySelector("img");
    img.addEventListener("error", () => {
      img.onerror = null;
      img.src = wardrobeFallback(item.label, item.tone || tone);
    });

    button.addEventListener("click", () => {
      if (button.disabled) return;
      state.wardrobeSource = "wardrobe";
      if (groupId === "shirt") state.selectedShirtId = item.id;
      if (groupId === "pants") state.selectedPantsId = item.id;
      if (groupId === "dress") state.selectedDressId = item.id;
      renderWardrobeGroups();
      renderClientOutfitUpload();
      void refreshPayload().catch(() => {});
    });
    items.appendChild(button);
  }

  section.appendChild(items);
  return section;
}

function renderClientOutfitUpload() {
  wardrobeUploadHost.innerHTML = "";

  const input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.hidden = true;
  input.addEventListener("change", () => {
    syncClientOutfit(input.files?.[0] ?? null);
    state.wardrobeSource = state.clientOutfit ? "client" : "wardrobe";
    renderWardrobeGroups();
    renderWardrobeModes();
    renderClientOutfitUpload();
    void refreshPayload().catch(() => {});
  });

  const card = createPreviewCard({
    slot: state.clientOutfit,
    title: "Uploaded by Client",
    subtitle: "Client outfit source",
    kind: "outfit",
    active: state.wardrobeSource === "client" && Boolean(state.clientOutfit),
    onPick: () => input.click(),
  });

  wardrobeUploadHost.appendChild(input);
  wardrobeUploadHost.appendChild(card);

  if (clientOutfitToggleBtn) {
    clientOutfitToggleBtn.disabled = !state.clientOutfit;
    clientOutfitToggleBtn.classList.toggle("active", state.wardrobeSource === "client" && Boolean(state.clientOutfit));
    clientOutfitToggleBtn.textContent =
      state.wardrobeSource === "client" && state.clientOutfit ? "Client outfit active" : "Use client outfit";
    clientOutfitToggleBtn.onclick = () => {
      if (!state.clientOutfit) return;
      state.wardrobeSource = state.wardrobeSource === "client" ? "wardrobe" : "client";
      renderWardrobeModes();
      renderWardrobeGroups();
      renderClientOutfitUpload();
      void refreshPayload().catch(() => {});
    };
  }
}

function createPreviewCard({ slot, title, subtitle, onPick, kind, active = false }) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `upload-card ${slot?.previewUrl ? "filled" : ""} ${active ? "active" : ""}`;
  button.innerHTML = `
    <div class="upload-preview ${kind}-preview ${slot?.previewUrl ? "has-image" : ""}">
      ${
        slot?.previewUrl
          ? `<img src="${slot.previewUrl}" alt="${escapeHtml(title)}" />`
          : `<span class="upload-icon">⤴</span>`
      }
    </div>
    <div class="upload-meta">
      <strong>${escapeHtml(title)}</strong>
      <span>${escapeHtml(slot?.name ?? subtitle)}</span>
      <small>${escapeHtml(slot?.sizeLabel ?? (kind === "outfit" ? "Upload client outfit" : "Drop or choose an image"))}</small>
    </div>
  `;
  button.addEventListener("click", onPick);
  return button;
}

function mountHiddenInputs() {
  for (let index = 0; index < 4; index += 1) {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.hidden = true;
    fileInputs.push(input);
    fileInputPool.appendChild(input);
  }
}

function getEditorialSource() {
  return EDITORIAL_SOURCES.find((source) => source.key === state.selectedEditorialKey) || EDITORIAL_SOURCES[0];
}

function getReferencePayload() {
  return state.references.map((ref, index) =>
    ref
      ? {
          slot: index + 1,
          kind: index === 3 ? "body-pose-from-behind" : "reference",
          name: ref.name,
          size: ref.file.size,
        }
      : null,
  );
}

function getWardrobePayload() {
  return {
    mode: state.wardrobeMode,
    source: state.wardrobeSource,
    shirtId: state.selectedShirtId,
    pantsId: state.selectedPantsId,
    dressId: state.selectedDressId,
  };
}

/**
 * Platform errors (413, 504, gateway pages) come back as plain text, so parsing
 * JSON before checking response.ok replaces the real reason with a parser error.
 */
async function readJsonResponse(response, fallbackMessage) {
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!response.ok) {
    const detail = data?.error || data?.message
      || text.trim().split("\n").find(Boolean)
      || `${response.status} ${response.statusText}`;
    // Vercel rejects oversized uploads at the edge with an opaque 503/413.
    const hint = !data && (response.status === 503 || response.status === 413)
      ? " (the upload was most likely too large -- try smaller reference images)"
      : "";
    throw new Error(`${fallbackMessage}: ${String(detail).slice(0, 180)}${hint}`);
  }

  return data ?? {};
}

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

  const name = `${file.name.replace(/\.[^.]+$/, "")}.jpg`;
  return new File([blob], name, { type: "image/jpeg" });
}

function totalBytes(files) {
  return files.reduce((sum, file) => sum + (file?.size || 0), 0);
}

/** Reads a File as bare base64, without the data: URL prefix. */
function toBase64Image(file) {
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

/** Steps down through UPLOAD_STEPS until the whole batch fits the budget. */
async function prepareUploads(files) {
  let prepared = null;

  for (const step of UPLOAD_STEPS) {
    prepared = await Promise.all(files.map((file) => shrinkImage(file, step.edge, step.quality)));
    if (totalBytes(prepared) <= MAX_TOTAL_UPLOAD_BYTES) return prepared;
  }

  const mb = (totalBytes(prepared) / 1024 / 1024).toFixed(1);
  throw new Error(`Images still total ${mb} MB after compression, over the ${Math.round(MAX_TOTAL_UPLOAD_BYTES / 1024)} KB upload limit. Try simpler or smaller images.`);
}

/**
 * The render runs for 3-11 minutes, far beyond any serverless request limit, so
 * the wait happens here rather than inside the function.
 */
async function waitForOutputs(promptId) {
  const startedAt = Date.now();

  while (Date.now() - startedAt < MAX_WAIT_MS) {
    const response = await fetch(`/api/workflow/status?promptId=${encodeURIComponent(promptId)}`);
    const status = await readJsonResponse(response, "Status check failed");

    if (status.state === "failed") throw new Error(status.error || "Comfy Cloud job failed.");
    if (status.state === "success") return status.outputs || [];

    renderWaiting(Date.now() - startedAt);
    await sleep(POLL_INTERVAL_MS);
  }

  throw new Error("Timed out after 20 minutes. The job may still finish in Comfy Cloud.");
}

function renderWaiting(elapsedMs) {
  const seconds = Math.floor(elapsedMs / 1000);
  const clock = `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
  resultGridEmptyState(`Rendering on Comfy Cloud... ${clock} elapsed. Typical runs take 3-11 minutes.`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function refreshPayload() {
  modeLabel.textContent = state.workflowMode;
  selectionHint.textContent = state.wardrobeSource === "client"
    ? "Client outfit selected. Wardrobe cards are cleared."
    : "Ready for character download.";

  try {
    const response = await fetch("/api/workflow/render", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: state.clientId,
        mode: state.workflowMode,
        prompt: promptInput.value,
        seed: state.seed,
        width: state.width,
        height: state.height,
        wardrobe: getWardrobePayload(),
        clientOutfit: state.clientOutfit
          ? {
              name: state.clientOutfit.name,
              size: state.clientOutfit.file.size,
            }
          : null,
        references: getReferencePayload(),
      }),
    });

    const payload = await readJsonResponse(response, "Workflow preview failed");

    state.payload = payload;
    activeNodeLabel.textContent = `${state.payload.activeNodeTitle} (${state.payload.activeNodeId})`;
    payloadPreview.textContent = JSON.stringify(state.payload, null, 2);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Workflow preview failed";
    payloadPreview.textContent = JSON.stringify({ error: message }, null, 2);
    activeNodeLabel.textContent = "Unavailable";
    throw error;
  }
}

function updateSelectionLabels() {
  selectionHint.textContent = state.wardrobeSource === "client"
    ? "Client outfit selected. Wardrobe cards are cleared."
    : "Ready for character download.";
  generateCharacterBtn.disabled = false;
}

async function runGeneration(mode) {
  if (state.references.some((ref) => !ref?.file)) {
    showToast("Please upload all 4 reference images first.", true);
    return;
  }

  const button = generateCharacterBtn;
  const originalText = button.textContent;
  button.disabled = true;
  button.textContent = "Generating character download...";
  setStep(2);

  try {
    const sourceFiles = state.references.map((ref) => ref.file);
    if (state.clientOutfit?.file) sourceFiles.push(state.clientOutfit.file);

    button.textContent = "Preparing images...";
    const prepared = await prepareUploads(sourceFiles);
    const encoded = await Promise.all(prepared.map(toBase64Image));

    button.textContent = "Submitting to Comfy Cloud...";
    const response = await fetch("/api/workflow/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: state.clientId,
        mode,
        prompt: promptInput.value,
        seed: state.seed,
        width: state.width,
        height: state.height,
        wardrobe: getWardrobePayload(),
        selectedEditorialNodeId: getEditorialSource().nodeId,
        references: getReferencePayload(),
        referenceImages: encoded.slice(0, REFERENCE_COUNT),
        clientOutfitImage: state.clientOutfit?.file ? encoded[REFERENCE_COUNT] : null,
      }),
    });
    const submitted = await readJsonResponse(response, "Generation failed");

    button.textContent = "Rendering...";
    renderWaiting(0);
    const outputs = await waitForOutputs(submitted.promptId);

    state.latestOutputs = outputs;
    if (outputs.length) {
      renderResults(outputs);
    } else {
      resultGridEmptyState("Job finished but returned no downloadable outputs.");
    }

    state.workflowMode = mode;
    updateSelectionLabels();
    await refreshPayload();
    setStep(2);
    showToast(`Done: ${outputs.length} asset${outputs.length === 1 ? "" : "s"} generated.`);
  } catch (error) {
    showToast(error.message, true);
    resultGridEmptyState(error.message);
  } finally {
    button.disabled = false;
    button.textContent = originalText;
  }
}

function renderResults(outputs) {
  const resultGrid = document.getElementById("resultGrid");
  const order = ["209", "89", "90", "91", "114"];
  const filtered = outputs
    .filter((asset) => order.includes(String(asset.nodeId)))
    .sort((a, b) => order.indexOf(String(a.nodeId)) - order.indexOf(String(b.nodeId)));

  if (!filtered.length) {
    resultGridEmptyState("Job completed, but final outputs were not returned.");
    return;
  }

  resultGrid.className = "result-grid";
  resultGrid.innerHTML = filtered
    .map((asset) => {
      const media =
        asset.kind === "video"
          ? `<video src="${asset.url}" controls playsinline preload="metadata"></video>`
          : `<img src="${asset.url}" alt="${escapeHtml(asset.label)}">`;
      return `
        <figure class="asset" data-node-id="${escapeHtml(asset.nodeId)}">
          <div class="asset-media">${media}</div>
          <figcaption>
            <strong>${escapeHtml(asset.label)}</strong>
            <a class="download-btn" href="${asset.downloadUrl || asset.url}" download="${escapeHtml(asset.filename)}">Download file</a>
          </figcaption>
        </figure>
      `;
    })
    .join("");

  resultGrid.querySelectorAll(".asset").forEach((card) => {
    card.addEventListener("click", () => {
      const nodeId = card.getAttribute("data-node-id");
      void refreshPayload().catch(() => {});
    });
  });
}

function resultGridEmptyState(message) {
  const resultGrid = document.getElementById("resultGrid");
  resultGrid.className = "result-grid empty";
  resultGrid.innerHTML = `<div class="empty-state">${escapeHtml(message)}</div>`;
}

function setStep(index) {
  steps.forEach((step, stepIndex) => {
    step.classList.toggle("active", stepIndex === index);
    step.classList.toggle("done", stepIndex < index);
  });
}

function showToast(message, error = false) {
  toast.hidden = false;
  toast.textContent = message;
  toast.classList.toggle("error", error);
  window.clearTimeout(showToast.timer);
  showToast.timer = window.setTimeout(() => {
    toast.hidden = true;
  }, 4200);
}

function formatFileSize(bytes) {
  if (!bytes) return "";
  const units = ["B", "KB", "MB", "GB"];
  let size = bytes;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }
  return `${size.toFixed(size < 10 && index > 0 ? 1 : 0)} ${units[index]}`;
}

function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  })[char]);
}

function wardrobeFallback(label, tone) {
  const safeLabel = escapeHtml(label);
  const safeTone = escapeHtml(tone);
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="640" height="640" viewBox="0 0 640 640">
      <defs>
        <linearGradient id="g" x1="0" x2="0" y1="0" y2="1">
          <stop offset="0%" stop-color="#12141a" />
          <stop offset="100%" stop-color="#1b1f2a" />
        </linearGradient>
      </defs>
      <rect width="640" height="640" fill="url(#g)" />
      <rect x="44" y="44" width="552" height="552" rx="18" fill="none" stroke="rgba(255,255,255,.16)" stroke-dasharray="10 8"/>
      <text x="70" y="150" fill="#f3c567" font-size="56" font-family="Space Mono, monospace">${safeLabel}</text>
      <text x="70" y="210" fill="#7f8596" font-size="26" font-family="Space Grotesk, sans-serif">${safeTone}</text>
    </svg>
  `;
  return `data:image/svg+xml;charset=UTF-8,${encodeURIComponent(svg)}`;
}

generateCharacterBtn.addEventListener("click", () => {
  state.workflowMode = "character-sheet";
  renderWardrobeModes();
  void runGeneration("character-sheet");
});

promptInput.addEventListener("input", () => {
  refreshPayload().catch(() => {});
});
