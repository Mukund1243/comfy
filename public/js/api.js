/**
 * Platform errors (413, 503, gateway pages) come back as plain text, so reading
 * the body as text first keeps the real reason instead of losing it to a parse
 * failure. Vercel words an oversized upload as "The deployment is currently
 * unavailable", which says nothing about size, hence the hint.
 */
async function parseJson(response) {
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = null;
  }

  if (!response.ok) {
    const detail = payload?.message || payload?.error
      || text.trim().split("\n").find(Boolean)
      || `Request failed (${response.status})`;
    const hint = !payload && (response.status === 503 || response.status === 413)
      ? " (the upload was too large — a long or high-quality voice sample is the usual cause, then the reference photos)"
      : "";
    throw new Error(`${String(detail).slice(0, 180)}${hint}`);
  }

  return payload ?? {};
}

export async function getIntake() {
  const response = await fetch("/api/intake");
  return parseJson(response);
}

export async function getTalents() {
  const response = await fetch("/api/talents");
  const payload = await parseJson(response);
  return payload.talents;
}

export async function getTalent(id) {
  const response = await fetch(`/api/talents/${encodeURIComponent(id)}`);
  const payload = await parseJson(response);
  return payload.talent;
}

/** Submits the job and returns a pending talent; the render is watched by getTalentStatus. */
export async function createTalent(body, signal) {
  const response = await fetch("/api/talents", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  const payload = await parseJson(response);
  return payload.talent;
}

export async function getTalentStatus(id) {
  const response = await fetch(`/api/talents/${encodeURIComponent(id)}/status`);
  return parseJson(response);
}

export async function deleteTalent(id) {
  const response = await fetch(`/api/talents/${encodeURIComponent(id)}`, { method: "DELETE" });
  return parseJson(response);
}

export async function generateVoiceSample(talentId, audioEntry, script, trimDuration) {
  const response = await fetch(`/api/talents/${encodeURIComponent(talentId)}/voice`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ audio: audioEntry, voiceScript: script, voiceTrimDuration: trimDuration }),
  });
  const payload = await parseJson(response);
  return payload.talent;
}

/** Returns the cloned audio as a Blob. Sends base64 JSON: multipart 503s on Vercel. */
export async function previewVoiceSample(script, audioEntry, trimDuration) {
  const response = await fetch("/api/voice-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ voiceScript: script, audio: audioEntry, voiceTrimDuration: trimDuration }),
  });
  if (!response.ok) {
    // The error path answers JSON; reuse parseJson so 413/503 text pages still read well.
    await parseJson(response);
  }
  return response.blob();
}

export async function cancelGeneration(requestId) {
  const response = await fetch(`/api/generations/${encodeURIComponent(requestId)}/cancel`, { method: "POST" });
  return parseJson(response);
}

export async function getMe() {
  const response = await fetch("/api/auth/me");
  const payload = await parseJson(response);
  return payload.user;
}

export async function signup(email, password) {
  const response = await fetch("/api/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const payload = await parseJson(response);
  return payload.user;
}

export async function login(email, password) {
  const response = await fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const payload = await parseJson(response);
  return payload.user;
}

export async function logout() {
  const response = await fetch("/api/auth/logout", { method: "POST" });
  return parseJson(response);
}

/** Returns { user, warning }. A rejected key throws with the reason. */
export async function updateApiKey(apiKey) {
  const response = await fetch("/api/account/api-key", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apiKey }),
  });
  const payload = await parseJson(response);
  return { user: payload.user, warning: payload.warning };
}
