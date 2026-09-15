import { getTalents, deleteTalent, getTalentStatus } from "../api.js";
import { escapeHtml, showToast, talentState } from "../util.js";
import { goToTalent } from "../router.js";
import { openPipeline } from "./pipeline.js";
import { getQueueSnapshot, onQueueChange, cancelQueuedJob } from "../queue.js";

let queueUnsubscribe = null;
let cachedTalents = [];

const RESUME_LIMIT = 3;

/**
 * Collects twins whose render finished while nobody was watching.
 *
 * A talent only leaves "pending" when a browser polls its status, so closing
 * the tab mid-render left the record pending forever and the finished outputs
 * uncollected -- work the user had paid for and could not reach. The status
 * route already does the whole recovery, it just needed calling again.
 *
 * Capped, and deliberately off the render path: each resume can download five
 * assets, and returning to a pile of stuck twins should not stall the roster.
 */
async function resumePending() {
  const pending = cachedTalents.filter((talent) => talent.status === "pending").slice(0, RESUME_LIMIT);
  if (!pending.length) return;

  const results = await Promise.all(pending.map(async (talent) => {
    try {
      const status = await getTalentStatus(talent.id);
      return status.state !== "running";
    } catch {
      return false; // still pending; the next visit tries again
    }
  }));

  // Re-read rather than merging the full record into the roster projection.
  if (results.some(Boolean)) renderRoster();
}

export async function renderRoster() {
  const gallery = document.getElementById("gallery");
  const statTwins = document.getElementById("statTwins");
  gallery.innerHTML = `<div class="empty-roster">Loading your twins...</div>`;

  let talents = [];
  try {
    talents = await getTalents();
  } catch (error) {
    gallery.innerHTML = `<div class="empty-roster">${escapeHtml(error.message)}</div>`;
    return;
  }

  cachedTalents = talents;
  statTwins.textContent = String(talents.length);
  renderGallery();
  resumePending();

  if (!queueUnsubscribe) {
    queueUnsubscribe = onQueueChange(() => {
      const view = document.getElementById("view-roster");
      if (view && !view.hidden) renderGallery();
    });
  }
}

/** The reason a twin is not simply finished, or its date when it is. */
function rosterSubtitle(talent) {
  if (talent.status === "failed") return talent.error || "Generation failed.";
  if (talent.status === "pending") return "Still rendering...";
  if (talent.status === "cancelled") return "Cancelled.";
  if (talent.missingAssets?.length) return `Missing ${talent.missingAssets.join(", ")}`;
  return new Date(talent.createdAt).toLocaleDateString();
}

function renderGallery() {
  const gallery = document.getElementById("gallery");
  gallery.innerHTML = "";

  for (const job of getQueueSnapshot()) {
    if (job.status !== "queued" && job.status !== "generating") continue;
    const card = document.createElement("div");
    card.className = "twin";
    card.innerHTML = `
      <div class="cov">
        <div class="vp">
          <i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>
          <span class="ph"><span class="spin"></span>${job.status === "queued" ? "Queued" : "Generating..."}</span>
        </div>
        <button type="button" class="iconbtn del-btn" aria-label="Cancel ${escapeHtml(job.name)}" title="Cancel"><svg class="ic" style="width:15px;height:15px"><use href="#i-x"/></svg></button>
      </div>
      <div class="tmeta"><div class="tn">${escapeHtml(job.name)}</div><div class="ts">${job.status === "queued" ? "Waiting..." : "In progress"}</div></div>
    `;
    card.querySelector(".del-btn").addEventListener("click", (event) => {
      event.stopPropagation();
      cancelQueuedJob(job.id);
    });
    gallery.appendChild(card);
  }

  for (const talent of cachedTalents) {
    const card = document.createElement("div");
    card.className = "twin";
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");
    card.innerHTML = `
      <div class="cov">
        <div class="vp ${talent.coverUrl ? "filled" : ""}">
          <i class="corner tl"></i><i class="corner tr"></i><i class="corner bl"></i><i class="corner br"></i>
          ${
            talent.coverUrl
              ? `<img src="${talent.coverUrl}" alt="${escapeHtml(talent.name)}">`
              : `<span class="ph"><svg class="ic" style="width:22px;height:22px"><use href="#i-image"/></svg>9:16</span>`
          }
        </div>
        <span class="pill ${talentState(talent).cls}">${talentState(talent).spin ? '<span class="spin"></span>' : ""}${talentState(talent).label}</span>
        <button type="button" class="iconbtn del-btn" aria-label="Delete ${escapeHtml(talent.name)}" title="Delete"><svg class="ic" style="width:15px;height:15px"><use href="#i-trash"/></svg></button>
        <span class="hint"><svg class="ic" style="width:14px;height:14px"><use href="#i-right"/></svg> View twin</span>
      </div>
      <div class="tmeta"><div class="tn">${escapeHtml(talent.name)}</div><div class="ts" title="${escapeHtml(talent.error || "")}">${escapeHtml(rosterSubtitle(talent))}</div></div>
    `;
    card.addEventListener("click", () => goToTalent(talent.id));
    card.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") goToTalent(talent.id);
    });
    card.querySelector(".del-btn").addEventListener("click", async (event) => {
      event.stopPropagation();
      if (!confirm(`Delete "${talent.name}" from your library? This can't be undone.`)) return;
      try {
        await deleteTalent(talent.id);
        showToast(`Deleted "${talent.name}".`);
        renderRoster();
      } catch (error) {
        showToast(error.message, true);
      }
    });
    gallery.appendChild(card);
  }

  const newTile = document.createElement("button");
  newTile.className = "twin";
  newTile.innerHTML = `
    <div class="newtile">
      <div class="plus"><svg class="ic" style="width:22px;height:22px"><use href="#i-plus"/></svg></div>
      <div class="nt">Generate new twin</div>
      <div class="ns">Run the pipeline</div>
    </div>
  `;
  newTile.addEventListener("click", () => openPipeline());
  gallery.appendChild(newTile);
}
