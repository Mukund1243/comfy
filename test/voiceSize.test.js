import assert from "node:assert/strict";
import { test } from "node:test";
import {
  encodeWav,
  resolveMaxSeconds,
  ALLOWED_DURATIONS_SEC,
  TARGET_SAMPLE_RATE,
  MAX_DURATION_SEC,
} from "../public/js/audioTrim.js";
import { MAX_TOTAL_UPLOAD_BYTES } from "../public/js/uploads.js";

/** Minimal stand-in for an AudioBuffer; encodeWav only reads these four things. */
function fakeBuffer(seconds, sampleRate, channels) {
  const length = Math.floor(seconds * sampleRate);
  return {
    numberOfChannels: channels,
    sampleRate,
    length,
    getChannelData: () => new Float32Array(length),
  };
}

const base64Size = (bytes) => Math.ceil(bytes / 3) * 4;
// Vercel refuses a function request body above ~4.3 MB, measured against this
// deployment: 4.2 MB passes, 4.4 MB returns 413 FUNCTION_PAYLOAD_TOO_LARGE.
const VERCEL_BODY_LIMIT = 4.3 * 1024 * 1024;
const JSON_OVERHEAD = 4096;

const speechWav = (seconds) => encodeWav(fakeBuffer(seconds, TARGET_SAMPLE_RATE, 1)).size;

test("falls back to the longest reference length when the value is not offered", () => {
  assert.equal(resolveMaxSeconds(30), 30);
  assert.equal(resolveMaxSeconds("60"), 60);
  assert.equal(resolveMaxSeconds(undefined), MAX_DURATION_SEC);
  assert.equal(resolveMaxSeconds(45), MAX_DURATION_SEC);
  assert.equal(resolveMaxSeconds("nonsense"), MAX_DURATION_SEC);
});

test("every offered reference length fits the body limit alongside four photos", () => {
  for (const seconds of ALLOWED_DURATIONS_SEC) {
    const audio = speechWav(seconds);
    const images = MAX_TOTAL_UPLOAD_BYTES - audio;
    assert.ok(images > 0, `${seconds}s audio must not consume the whole budget`);

    const body = base64Size(images) + base64Size(audio) + JSON_OVERHEAD;
    assert.ok(
      body < VERCEL_BODY_LIMIT,
      `${seconds}s body ${(body / 1024 / 1024).toFixed(2)} MB must fit`,
    );
  }
});

test("the longest reference length still leaves a usable photo budget", () => {
  // The 1280px rung measures ~1.0 MB for four photos; below that the twin's
  // face detail starts to visibly suffer.
  const images = MAX_TOTAL_UPLOAD_BYTES - speechWav(MAX_DURATION_SEC);
  assert.ok(
    images > 1.0 * 1024 * 1024,
    `60s audio leaves only ${(images / 1024 / 1024).toFixed(2)} MB for photos`,
  );
});

test("the shorter reference length buys back photo quality", () => {
  const at30 = MAX_TOTAL_UPLOAD_BYTES - speechWav(30);
  const at60 = MAX_TOTAL_UPLOAD_BYTES - speechWav(60);
  assert.ok(at30 > at60, "30s must leave more room for photos than 60s");
  // 1536px measures ~1.27 MB for four photos, so 30s must clear that rung.
  assert.ok(at30 > 1.3 * 1024 * 1024, "30s must keep the 1536px photo rung");
});

test("the source format is what used to blow the body limit", () => {
  // 60s 44.1kHz stereo: what the encoder produced before it downsampled.
  const before = encodeWav(fakeBuffer(MAX_DURATION_SEC, 44100, 2)).size;
  const after = speechWav(MAX_DURATION_SEC);
  assert.ok(before > 10 * 1024 * 1024, "source-rate stereo should be over 10 MB");
  assert.ok(after * 5 < before, "downsampling should cut it by more than 5x");
  assert.ok(base64Size(before) > VERCEL_BODY_LIMIT, "the old payload must exceed the limit");
});

test("writes a valid 16-bit mono WAV header", () => {
  const blob = encodeWav(fakeBuffer(1, TARGET_SAMPLE_RATE, 1));
  assert.equal(blob.type, "audio/wav");
  assert.equal(blob.size, 44 + TARGET_SAMPLE_RATE * 2);
});
