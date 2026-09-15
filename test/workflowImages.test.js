import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  WARDROBE_ITEMS,
  buildComfyUIPayload,
  imageRef,
  loadWorkflowGraph,
  patchImageNodes,
  usedWardrobeItems,
} from "../lib/workflow.js";

const graph = loadWorkflowGraph();
const loadImageNodes = (wf) =>
  Object.entries(wf).filter(([, n]) => n?.class_type === "LoadImage");

/**
 * The bug this guards: the workflow ships with content-hash filenames from its
 * author's Comfy account. Any node still carrying one fails the render on every
 * other API key with "the input file '<hash>.png' doesn't exist".
 */
test("no LoadImage keeps a filename from the source workflow", () => {
  for (const mode of ["shirt-pants", "shirt", "pants", "dress"]) {
    const payload = buildComfyUIPayload(graph, { wardrobe: { mode } });
    const refs = ["r1.jpg", "r2.jpg", "r3.jpg", "r4.jpg"];
    const worn = Object.fromEntries(
      usedWardrobeItems(payload.wardrobe).map((id) => [id, WARDROBE_ITEMS[id].file]),
    );
    patchImageNodes(payload.workflow, { refs, outfit: null, wardrobe: worn });

    const ours = new Set([...refs, ...Object.values(worn)]);
    for (const [id, node] of loadImageNodes(payload.workflow)) {
      assert.ok(ours.has(node.inputs.image), `node ${id} (${mode}) kept ${node.inputs.image}`);
    }
  }
});

test("the chosen garment lands on its own node", () => {
  const payload = buildComfyUIPayload(graph, {
    wardrobe: { mode: "shirt-pants", shirtId: "shirt-c", pantsId: "pants-b" },
  });
  patchImageNodes(payload.workflow, {
    refs: ["r1.jpg"],
    wardrobe: { "shirt-c": "Shirt-C.png", "pants-b": "Pants-B.png" },
  });
  assert.equal(payload.workflow["164"].inputs.image, "Shirt-C.png", "shirt-c -> node 164");
  assert.equal(payload.workflow["170"].inputs.image, "Pants-B.png", "pants-b -> node 170");
});

test("each item's node id matches that node's title in the workflow", () => {
  // The repo PNGs are re-encoded copies and do not hash to the workflow's
  // filenames, so the title is the only thing tying an item to its node.
  for (const item of Object.values(WARDROBE_ITEMS)) {
    assert.equal(graph[item.node]?._meta?.title, item.label, `node ${item.node}`);
  }
});

test("every wardrobe asset exists on disk", () => {
  for (const item of Object.values(WARDROBE_ITEMS)) {
    const path = join("public", "assets", "wardrobe", item.file);
    assert.ok(existsSync(path), `missing ${path}`);
  }
});

test("only the worn garments are uploaded", () => {
  const pick = (w) => usedWardrobeItems({ source: "wardrobe", shirtId: "shirt-a", pantsId: "pants-a", dressId: "dress-a", ...w });
  assert.deepEqual(pick({ mode: "shirt-pants" }), ["shirt-a", "pants-a"]);
  assert.deepEqual(pick({ mode: "dress" }), ["dress-a"]);
  assert.deepEqual(pick({ mode: "shirt" }), ["shirt-a"]);
  assert.deepEqual(pick({ source: "client", mode: "shirt-pants" }), [], "a client outfit needs none");
});

test("a subfolder is included in the reference Comfy resolves", () => {
  assert.equal(imageRef({ filename: "a.png", subfolder: "" }), "a.png");
  assert.equal(imageRef({ filename: "a.png", subfolder: "sub" }), "sub/a.png");
});

test("an unknown garment id falls back instead of throwing", () => {
  const payload = buildComfyUIPayload(graph, { wardrobe: { mode: "shirt-pants", shirtId: "nope" } });
  assert.ok(WARDROBE_ITEMS[payload.wardrobe.shirtId], "resolves to a real item");
});
