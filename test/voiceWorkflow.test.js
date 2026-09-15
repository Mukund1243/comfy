import assert from "node:assert/strict";
import { test } from "node:test";
import {
  loadVoiceWorkflowGraph,
  buildVoiceCloningPayload,
  ALLOWED_TRIM_DURATIONS,
  DEFAULT_TRIM_DURATION,
} from "../lib/voiceWorkflow.js";

const graph = loadVoiceWorkflowGraph();
const build = (overrides = {}) =>
  buildVoiceCloningPayload(graph, {
    script: "Hello there.",
    audioFilename: "uploaded-sample.wav",
    ...overrides,
  });

test("every node the builder patches exists in the source graph", () => {
  // Upstream rewired this graph from ElevenLabs to Fish Audio, renumbering the
  // nodes. A stale id here fails silently at build time and only surfaces as a
  // Comfy error mid-render, which is how the LoadImage regression was missed.
  const { workflow } = build();
  assert.equal(workflow["12"].class_type, "TextBox1");
  assert.equal(workflow["8"].class_type, "LoadAudio");
  assert.equal(workflow["10"].class_type, "SaveAudioAdvanced");
  assert.equal(workflow["18"].class_type, "TrimAudioDuration");
});

test("no audio node keeps a filename from the source workflow", () => {
  // The image workflow shipped 13 LoadImage nodes still pointing at the original
  // author's uploads, which exist in no other Comfy account. Same guard here.
  const { workflow } = build();
  const sourceNames = new Set(
    Object.values(graph)
      .filter((node) => node?.class_type === "LoadAudio")
      .map((node) => node.inputs?.audio),
  );
  for (const [id, node] of Object.entries(workflow)) {
    if (node?.class_type !== "LoadAudio") continue;
    assert.equal(node.inputs.audio, "uploaded-sample.wav", `node ${id} was not patched`);
    assert.ok(!sourceNames.has(node.inputs.audio), `node ${id} kept a source filename`);
  }
});

test("the script the user typed is what the voice says", () => {
  const { workflow } = build({ script: "Quarterly numbers are in." });
  assert.equal(workflow["12"].inputs.text1, "Quarterly numbers are in.");
});

test("a missing script becomes an empty string, never undefined", () => {
  // undefined would serialise out of the JSON body and Comfy would reject the
  // graph with a validation error rather than a message anyone can act on.
  const { workflow } = build({ script: undefined });
  assert.equal(workflow["12"].inputs.text1, "");
});

test("only the offered reference lengths reach the workflow", () => {
  for (const seconds of ALLOWED_TRIM_DURATIONS) {
    assert.equal(build({ trimDuration: seconds }).workflow["18"].inputs.duration, seconds);
    assert.equal(build({ trimDuration: String(seconds) }).workflow["18"].inputs.duration, seconds);
  }
  for (const bad of [undefined, null, "", 0, -30, 45, 3600, "nonsense", {}]) {
    assert.equal(
      build({ trimDuration: bad }).workflow["18"].inputs.duration,
      DEFAULT_TRIM_DURATION,
      `${JSON.stringify(bad)} should fall back to the default`,
    );
  }
});

test("building does not mutate the shared source graph", () => {
  const before = JSON.stringify(graph);
  build({ script: "mutate me", trimDuration: 30 });
  assert.equal(JSON.stringify(graph), before, "the cached graph was mutated between requests");
});

test("the save node the caller polls is the one that writes audio", () => {
  const { workflow, saveAudioNodeId } = build();
  assert.equal(workflow[saveAudioNodeId].class_type, "SaveAudioAdvanced");
});
