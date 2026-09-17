import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const SOURCE_PATH = resolve("workflow-source", "Ai-TOOLS-API-V2.json");

const MODE_MAP = {
  "character-sheet": {
    nodeId: "56",
    label: "Character Sheet",
  },
  "outfit-transfer": {
    nodeId: "346",
    label: "Outfit Transfer",
  },
  "editorial-still": {
    nodeId: "149",
    label: "Editorial Still",
  },
  "video-prompt": {
    nodeId: "152",
    label: "Video Prompt",
  },
};

/**
 * One row per wardrobe item: which LoadImage node holds it, and which file in
 * public/assets/wardrobe is its source.
 *
 * The garment files have to be uploaded to the user's own Comfy account and
 * written into these nodes. The workflow ships with content-hash filenames
 * baked in by its author, which exist only in that author's Comfy input folder,
 * so on any other key the render dies late with
 * "the input file '<hash>.png' doesn't exist ... (node 162: LoadImage)".
 *
 * The switch index is the item's position in its group, so it is derived rather
 * than written twice.
 */
const WARDROBE_ITEMS = {
  "shirt-a": { group: "shirt", label: "Shirt A", node: "162", file: "Shirt-A.png" },
  "shirt-b": { group: "shirt", label: "Shirt B", node: "163", file: "Shirt-B.png" },
  "shirt-c": { group: "shirt", label: "Shirt C", node: "164", file: "Shirt-C.png" },
  "shirt-d": { group: "shirt", label: "Shirt D", node: "165", file: "Shirt-D.png" },
  "pants-a": { group: "pants", label: "Pants A", node: "169", file: "Pants-A.png" },
  "pants-b": { group: "pants", label: "Pants B", node: "170", file: "Pants-B.png" },
  "pants-c": { group: "pants", label: "Pants C", node: "171", file: "Pants-C.png" },
  "pants-d": { group: "pants", label: "Pants D", node: "172", file: "Pants-D.png" },
  "dress-a": { group: "dress", label: "Dress A", node: "175", file: "Dress-A.png" },
  "dress-b": { group: "dress", label: "Dress B", node: "176", file: "Dress-B.png" },
  "dress-c": { group: "dress", label: "Dress C", node: "177", file: "Dress-C.png" },
  "dress-d": { group: "dress", label: "Dress D", node: "178", file: "Dress-D.png" },
};

const CLIENT_OUTFIT_NODE = "355";
const REFERENCE_NODES = ["38", "12", "37", "160"];

const WARDROBE_SWITCH_NODES = { shirt: "161", pants: "168", dress: "174" };

/** Select indices are the item's 1-based position within its group. */
const WARDROBE_SELECT_MAP = Object.fromEntries(
  Object.entries(WARDROBE_SWITCH_NODES).map(([group, nodeId]) => {
    const ids = Object.keys(WARDROBE_ITEMS).filter((id) => WARDROBE_ITEMS[id].group === group);
    return [group, { nodeId, items: Object.fromEntries(ids.map((id, i) => [id, i + 1])) }];
  }),
);

/** The output nodes a finished render is collected from, keyed by node id. */
const TALENT_ASSET_NODES = {
  "209": { key: "characterDownload", base: "character-download", label: "character sheet" },
  "89": { key: "editorial1", base: "editorial-1", label: "editorial 1" },
  "90": { key: "editorial2", base: "editorial-2", label: "editorial 2" },
  "91": { key: "editorial3", base: "editorial-3", label: "editorial 3" },
  "114": { key: "video", base: "video", label: "video" },
};

/** Nodes worth naming in the workflow summary: the image generator and the prompt writer. */
const HIGHLIGHT_NODES = ["56", "149"];

const EDITORIAL_SOURCE_NODE_MAP = {
  "editorial-1": "418",
  "editorial-2": "419",
  "editorial-3": "420",
};

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function loadWorkflowGraph() {
  return JSON.parse(readFileSync(SOURCE_PATH, "utf8"));
}

function findNode(graph, nodeId) {
  return graph[nodeId] ?? null;
}

function getPromptFromNode(node) {
  return typeof node?.inputs?.prompt === "string" ? node.inputs.prompt : "";
}

function applyOverrides(node, overrides) {
  if (!node || !overrides) return;

  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) {
      node.inputs[key] = value;
    }
  }
}

function setInput(node, key, value) {
  if (!node?.inputs) return;
  node.inputs[key] = value;
}

function setNodeSelect(workflow, nodeId, selectValue) {
  const node = findNode(workflow, nodeId);
  if (!node?.inputs || selectValue === undefined || selectValue === null) return;
  node.inputs.select = selectValue;
}


/** The garments this twin actually wears: a shirt and pants, or one dress. */
function usedWardrobeItems({ mode, source, shirtId, pantsId, dressId }) {
  if (source === "client") return [];
  if (mode === "dress") return [dressId];
  if (mode === "shirt") return [shirtId];
  if (mode === "pants") return [pantsId];
  return [shirtId, pantsId];
}

/** Comfy addresses an input as "subfolder/name.png" when it is not at the root. */
function imageRef(uploaded) {
  if (!uploaded) return null;
  return uploaded.subfolder ? `${uploaded.subfolder}/${uploaded.filename}` : uploaded.filename;
}

/**
 * Points every LoadImage in the graph at a file that exists on this API key.
 *
 * Nodes we have a real upload for get it. Every other LoadImage is pointed at
 * one of those uploads rather than left on the filename the workflow shipped
 * with. That is deliberate and it is the actual fix: the unused wardrobe
 * branches are all wired into the ImageMaskSwitch nodes, and `images1` is a
 * required input, so Comfy validates -- and executes -- them whether or not the
 * twin wears that garment. A dead filename that merely goes unread still fails
 * the render.
 *
 * Sweeping every node rather than a fixed list of ids also means the invariant
 * still holds if the workflow author adds an eighteenth LoadImage. The cost is
 * that a node genuinely meant to read a pre-existing file in the user's Comfy
 * folder would be overwritten; no such node exists today.
 */
function patchImageNodes(workflow, { refs = [], outfit = null, wardrobe = {} } = {}) {
  const named = new Map();
  REFERENCE_NODES.forEach((nodeId, index) => {
    if (refs[index]) named.set(nodeId, refs[index]);
  });
  for (const [itemId, ref] of Object.entries(wardrobe)) {
    const item = WARDROBE_ITEMS[itemId];
    if (item && ref) named.set(item.node, ref);
  }
  if (outfit) named.set(CLIENT_OUTFIT_NODE, outfit);

  // A garment reads better than a face if a branch we expect to be unused runs.
  const filler = Object.values(wardrobe)[0] ?? outfit ?? refs[0] ?? null;
  if (!filler) return;

  for (const [nodeId, node] of Object.entries(workflow)) {
    if (node?.class_type !== "LoadImage" || !node.inputs) continue;
    node.inputs.image = named.get(nodeId) ?? filler;
  }
}

function resolveWardrobeSelection(wardrobe = {}) {
  const mode = typeof wardrobe.mode === "string" ? wardrobe.mode : "shirt-pants";
  const source = typeof wardrobe.source === "string" ? wardrobe.source : "wardrobe";
  // Resolve to a KNOWN item id: anything else is indexed into later, and a
  // stray value from the client would read as an undefined wardrobe entry.
  const pick = (value, fallback) =>
    (typeof value === "string" && WARDROBE_ITEMS[value] ? value : fallback);
  const shirtId = pick(wardrobe.shirtId, "shirt-a");
  const pantsId = pick(wardrobe.pantsId, "pants-a");
  const dressId = pick(wardrobe.dressId, "dress-a");

  return {
    mode,
    source,
    shirtId,
    pantsId,
    dressId,
    shirtSelect: WARDROBE_SELECT_MAP.shirt.items[shirtId] ?? 1,
    pantsSelect: WARDROBE_SELECT_MAP.pants.items[pantsId] ?? 1,
    dressSelect: WARDROBE_SELECT_MAP.dress.items[dressId] ?? 1,
  };
}

function resolveEditorialStartFrame(body = {}) {
  const selected = typeof body.selectedEditorialNodeId === "string" ? body.selectedEditorialNodeId : "";
  if (selected && EDITORIAL_SOURCE_NODE_MAP[selected]) return EDITORIAL_SOURCE_NODE_MAP[selected];
  if (selected) return selected;
  return "418";
}

function getWorkflowSummary(graph) {
  return {
    sourceFile: "workflow-source/Ai-TOOLS-API-V2.json",
    modes: Object.entries(MODE_MAP).map(([key, mode]) => {
      const node = findNode(graph, mode.nodeId);
      return {
        key,
        label: mode.label,
        nodeId: mode.nodeId,
        title: node?._meta?.title ?? null,
        classType: node?.class_type ?? null,
        prompt: getPromptFromNode(node),
      };
    }),
    // By id, not by title: upstream renames these ("OpenAI GPT Image 2" ->
    // "2.5") and drops them (Gemini), and a title miss failed silently -- two
    // of the three had already rotted away before anyone noticed.
    highlights: HIGHLIGHT_NODES.filter((nodeId) => findNode(graph, nodeId)),
    totalNodes: Object.keys(graph).length,
  };
}

function buildComfyUIPayload(graph, body = {}) {
  const workflow = clone(graph);
  const requestedMode = body.mode && MODE_MAP[body.mode] ? body.mode : "character-sheet";
  const mode = MODE_MAP[requestedMode];
  const activeNode = findNode(workflow, mode.nodeId);

  if (!activeNode) {
    throw new Error(`Missing node ${mode.nodeId} for mode ${requestedMode}`);
  }

  if (typeof body.prompt === "string" && body.prompt.trim()) {
    activeNode.inputs.prompt = body.prompt;
  }

  if (body.seed !== undefined) {
    activeNode.inputs.seed = body.seed;
  }

  if (body.width !== undefined && body.height !== undefined) {
    activeNode.inputs["model.custom_width"] = body.width;
    activeNode.inputs["model.custom_height"] = body.height;
  }

  if (body.overrides && typeof body.overrides === "object") {
    applyOverrides(activeNode, body.overrides);
  }

  if (body.nodePatches && typeof body.nodePatches === "object") {
    for (const [nodeId, patch] of Object.entries(body.nodePatches)) {
      applyOverrides(findNode(workflow, nodeId), patch);
    }
  }

  const wardrobe = resolveWardrobeSelection(body.wardrobe);
  if (wardrobe.source !== "client") {
    setNodeSelect(workflow, "161", wardrobe.shirtSelect);
    setNodeSelect(workflow, "168", wardrobe.pantsSelect);
    setNodeSelect(workflow, "174", wardrobe.dressSelect);

    const wardrobeMode = wardrobe.mode;
    if (wardrobeMode === "shirt") {
      setNodeSelect(workflow, "193", 1);
      setNodeSelect(workflow, "187", 2);
    } else if (wardrobeMode === "pants") {
      setNodeSelect(workflow, "193", 2);
      setNodeSelect(workflow, "187", 2);
    } else if (wardrobeMode === "dress") {
      setNodeSelect(workflow, "187", 3);
    } else {
      setNodeSelect(workflow, "187", 1);
    }
  } else {
    // Client outfit mode uses the dedicated fourth branch in the main outfit switch.
    setNodeSelect(workflow, "187", 4);
  }

  const selectedEditorialNodeId = resolveEditorialStartFrame(body);
  setInput(findNode(workflow, "152"), "images", [selectedEditorialNodeId, 0]);
  setInput(findNode(workflow, "115"), "start_frame", [selectedEditorialNodeId, 0]);
  if (body.clientOutfit?.name) {
    setInput(findNode(workflow, "355"), "image", body.clientOutfit.name);
  }

  return {
    workflow,
    activeNodeId: mode.nodeId,
    activeNodeTitle: activeNode._meta?.title ?? mode.label,
    selectedPrompt: getPromptFromNode(activeNode),
    selectedEditorialNodeId,
    wardrobe,
  };
}

/**
 * Every node id this module and the server address by number, grouped by the
 * class_type each must have. Derived from the constants above rather than
 * retyped, so a test built on it cannot pass while the code uses other ids.
 */
const REQUIRED_NODES = {
  LoadImage: [
    ...REFERENCE_NODES,
    CLIENT_OUTFIT_NODE,
    ...Object.values(WARDROBE_ITEMS).map((item) => item.node),
  ],
  ImageMaskSwitch: Object.values(WARDROBE_SWITCH_NODES),
  OpenAIGPTImageNodeV2: ["56", "346"],
  OpenAIChatNode: ["149", "152"],
  ByteDanceSeedreamNodeV2: Object.values(EDITORIAL_SOURCE_NODE_MAP),
};

export {
  WARDROBE_ITEMS,
  TALENT_ASSET_NODES,
  REQUIRED_NODES,
  HIGHLIGHT_NODES,
  usedWardrobeItems,
  imageRef,
  patchImageNodes,
  buildComfyUIPayload,
  getWorkflowSummary,
  loadWorkflowGraph,
};
