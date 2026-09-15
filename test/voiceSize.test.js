import assert from "node:assert/strict";
import { test } from "node:test";
import { encodeWav, TARGET_SAMPLE_RATE, MAX_DURATION_SEC } from "../public/js/audioTrim.js";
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

test("a 15s speech clip encodes to about 469 KB", () => {
  const size = encodeWav(fakeBuffer(MAX_DURATION_SEC, TARGET_SAMPLE_RATE, 1)).size;
  assert.equal(size, 44 + MAX_DURATION_SEC * TARGET_SAMPLE_RATE * 2);
  assert.ok(size < 500 * 1024, `expected under 500 KB, got ${Math.round(size / 1024)} KB`);
});

test("the source format is what used to blow the body limit", () => {
  // 15s 44.1kHz stereo: what the encoder produced before it downsampled.
  const before = encodeWav(fakeBuffer(MAX_DURATION_SEC, 44100, 2)).size;
  const after = encodeWav(fakeBuffer(MAX_DURATION_SEC, TARGET_SAMPLE_RATE, 1)).size;
  assert.ok(before > 2.4 * 1024 * 1024, "source-rate stereo should be over 2.4 MB");
  assert.ok(after * 5 < before, "downsampling should cut it by more than 5x");

  const images = base64Size(MAX_TOTAL_UPLOAD_BYTES);
  assert.ok(images + base64Size(before) > VERCEL_BODY_LIMIT, "the old payload must exceed the limit");
  assert.ok(images + base64Size(after) < VERCEL_BODY_LIMIT, "the new payload must fit");
});

test("images plus voice fit the body limit once audio is reserved", () => {
  // The budget is a single pool: reserving the audio shrinks the image share.
  const audio = encodeWav(fakeBuffer(MAX_DURATION_SEC, TARGET_SAMPLE_RATE, 1)).size;
  const images = MAX_TOTAL_UPLOAD_BYTES - audio;
  assert.ok(images > 0, "audio must not consume the whole budget");

  const body = base64Size(images) + base64Size(audio) + 4096; // + JSON overhead
  assert.ok(body < VERCEL_BODY_LIMIT, `body ${(body / 1024 / 1024).toFixed(2)} MB must fit`);
  // And there must still be room for four usable photos (1536px rung ~= 1.27 MB).
  assert.ok(images > 1.3 * 1024 * 1024, "photos must keep their usual quality rung");
});

test("writes a valid 16-bit mono WAV header", () => {
  const blob = encodeWav(fakeBuffer(1, TARGET_SAMPLE_RATE, 1));
  assert.equal(blob.type, "audio/wav");
  assert.equal(blob.size, 44 + TARGET_SAMPLE_RATE * 2);
});
