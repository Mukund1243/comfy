import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HIGHLIGHT_NODES,
  REQUIRED_NODES,
  TALENT_ASSET_NODES,
  getWorkflowSummary,
  loadWorkflowGraph,
} from "../lib/workflow.js";

const graph = loadWorkflowGraph();

/**
 * Upstream edits this workflow as a whole file: it renumbers nodes, renames
 * them, and swaps models. Everything here is addressed by number or resolved
 * from the graph, and until this test existed a mismatch failed silently --
 * either mid-render in Comfy, or by quietly dropping a lookup. Two of the three
 * title lookups in getWorkflowSummary had already rotted away unnoticed.
 */
test("every node the code addresses by id exists, with the expected class_type", () => {
  for (const [classType, ids] of Object.entries(REQUIRED_NODES)) {
    for (const id of ids) {
      const node = graph[id];
      assert.ok(node, `node ${id} (expected ${classType}) is missing from the workflow`);
      assert.equal(
        node.class_type,
        classType,
        `node ${id} changed class_type, so the code patches the wrong kind of node`,
      );
    }
  }
});

test("every output node the render is collected from exists and saves something", () => {
  for (const [id, mapping] of Object.entries(TALENT_ASSET_NODES)) {
    const node = graph[id];
    assert.ok(node, `output node ${id} (${mapping.label}) is missing from the workflow`);
    // A missing output is what marked a whole twin failed and hid four good
    // stills, so each one has to actually be a save node.
    assert.match(
      node.class_type,
      /^Save/,
      `node ${id} (${mapping.label}) is ${node.class_type}, which saves nothing`,
    );
  }
});

test("the wardrobe switches really are switches, not plain image nodes", () => {
  // These take an integer select. Patching a select onto a node that has no
  // such input is a no-op, and the render silently uses the wrong garment.
  for (const id of REQUIRED_NODES.ImageMaskSwitch) {
    assert.ok("select" in graph[id].inputs, `switch ${id} has no select input`);
  }
});

test("no required node id is claimed twice under different class types", () => {
  const seen = new Map();
  for (const [classType, ids] of Object.entries(REQUIRED_NODES)) {
    for (const id of ids) {
      assert.equal(
        seen.get(id) ?? classType,
        classType,
        `node ${id} is expected to be both ${seen.get(id)} and ${classType}`,
      );
      seen.set(id, classType);
    }
  }
});

test("the workflow summary still resolves the nodes it highlights", () => {
  // This is the lookup that broke: it matched "OpenAI GPT Image 2" by title and
  // upstream renamed it to "2.5", so highlights silently went empty.
  const summary = getWorkflowSummary(graph);
  // Every highlight must resolve, not merely one of them: node 152 shares the
  // title "OpenAI ChatGPT" with 149, so a title-based lookup always kept one
  // survivor and a "length > 0" check would have stayed green through the rot.
  assert.deepEqual(summary.highlights, HIGHLIGHT_NODES);
  assert.equal(summary.totalNodes, Object.keys(graph).length);
});

test("every mode the UI offers points at a real prompt node", () => {
  for (const mode of getWorkflowSummary(graph).modes) {
    assert.ok(graph[mode.nodeId], `mode "${mode.key}" points at missing node ${mode.nodeId}`);
    assert.equal(mode.classType, graph[mode.nodeId].class_type);
    assert.ok(mode.prompt.length > 0, `mode "${mode.key}" has an empty prompt`);
  }
});
