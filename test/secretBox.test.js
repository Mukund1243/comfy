import assert from "node:assert/strict";
import { test } from "node:test";

process.env.USER_ENCRYPTION_KEY ??= "test-key-for-secretbox-unit-tests";
const { seal, open, isEncryptionConfigured } = await import("../lib/secretBox.js");

const record = {
  id: "b0d1c4f2-0000-4000-8000-000000000001",
  email: "a@example.com",
  passwordHash: "deadbeef:cafebabe",
  comfyApiKey: "comfyui-secret-key",
};

test("round-trips a user record", () => {
  assert.deepEqual(open(seal(record)), record);
});

test("ciphertext does not leak the plaintext secrets", () => {
  const sealed = seal(record);
  assert.ok(!sealed.includes("comfyui-secret-key"));
  assert.ok(!sealed.includes("a@example.com"));
  assert.ok(!sealed.includes("deadbeef"));
});

test("same input encrypts differently each time (random IV)", () => {
  assert.notEqual(seal(record), seal(record));
});

test("rejects a tampered ciphertext instead of returning garbage", () => {
  const sealed = seal(record);
  const flipped = `${sealed.slice(0, -2)}${sealed.slice(-2) === "AA" ? "AB" : "AA"}`;
  assert.equal(open(flipped), null);
});

test("rejects values that were never sealed", () => {
  assert.equal(open('{"comfyApiKey":"plain"}'), null);
  assert.equal(open(""), null);
  assert.equal(open(null), null);
  assert.equal(open("enc.v1.short"), null);
});

test("reports whether the key is configured", () => {
  assert.equal(isEncryptionConfigured(), true);
});
