import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

/**
 * node --check only parses. An import of a name the module does not export is
 * a load-time error it cannot see -- an upstream merge once imported a store
 * function that did not exist here, which would have kept the whole site from
 * starting while every other test stayed green.
 */
test("the server module loads and starts listening", async () => {
  const child = spawn(process.execPath, ["server.js"], {
    env: {
      ...process.env,
      PORT: "0",
      SESSION_SECRET: "boot-test",
      USER_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      BLOB_READ_WRITE_TOKEN: "",
      BLOB_STORE_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (d) => { output += d; });
  child.stderr.on("data", (d) => { output += d; });

  const started = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 15_000);
    child.stdout.on("data", () => { if (output.includes("running on")) { clearTimeout(timer); resolve(true); } });
    child.on("exit", () => { clearTimeout(timer); resolve(false); });
  });
  child.kill();
  assert.ok(started, `server did not start:\n${output.slice(0, 800)}`);
});
