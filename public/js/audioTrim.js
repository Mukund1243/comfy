import { showToast } from "./util.js";

// The reference length the user picks in the pipeline. Comfy trims to the same
// duration inside the workflow, so sending more than this is pure waste.
const ALLOWED_DURATIONS_SEC = [30, 60];
const MAX_DURATION_SEC = 60;

function resolveMaxSeconds(value) {
  const parsed = Number(value);
  return ALLOWED_DURATIONS_SEC.includes(parsed) ? parsed : MAX_DURATION_SEC;
}

// Speech, not music. The clip only has to carry a voice, and the whole request
// -- four photos and this -- has to fit Vercel's 4.5 MB body limit. At the
// source rate a 60s stereo 44.1kHz clip is 10 MB of WAV before base64 inflates
// it by a third; even 15s of it pushed real uploads over the limit and answered
// "Request Entity Too Large". Mono 16kHz is the usual rate for a cloning
// reference and puts 60s at 1.8 MB.
const TARGET_SAMPLE_RATE = 16000;

/**
 * Downmixes to mono and resamples; OfflineAudioContext does both on render.
 * Returns null where it is unavailable (older Safari) so the caller can fall
 * back to plain trimming rather than rejecting the sample outright.
 */
async function toMonoSpeechBuffer(audioBuffer, seconds) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline) return null;
  try {
    const length = Math.max(1, Math.ceil(seconds * TARGET_SAMPLE_RATE));
    const offline = new Offline(1, length, TARGET_SAMPLE_RATE);
    const source = offline.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(offline.destination);
    source.start();
    return await offline.startRendering();
  } catch (error) {
    console.warn("Could not resample the voice sample:", error);
    return null;
  }
}

/** Plain trim at the source rate, for when resampling is unavailable. */
function trimAtSourceRate(ctx, audioBuffer, seconds) {
  const length = Math.floor(seconds * audioBuffer.sampleRate);
  const out = ctx.createBuffer(audioBuffer.numberOfChannels, length, audioBuffer.sampleRate);
  for (let ch = 0; ch < audioBuffer.numberOfChannels; ch += 1) {
    out.copyToChannel(audioBuffer.getChannelData(ch).subarray(0, length), ch);
  }
  return out;
}

async function trimVoiceSample(file, maxSeconds = MAX_DURATION_SEC) {
  const arrayBuffer = await file.arrayBuffer();
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  const ctx = new AudioCtx();
  try {
    const audioBuffer = await ctx.decodeAudioData(arrayBuffer);
    const trimmed = audioBuffer.duration > maxSeconds;
    const seconds = Math.min(audioBuffer.duration, maxSeconds);

    const speech = (await toMonoSpeechBuffer(audioBuffer, seconds))
      ?? (trimmed ? trimAtSourceRate(ctx, audioBuffer, seconds) : null);
    // Nothing to do: cannot resample and nothing to cut.
    if (!speech) return { file, trimmed: false };

    const wavBlob = encodeWav(speech);
    const baseName = file.name.replace(/\.[^.]+$/, "");
    const suffix = trimmed ? `-${maxSeconds}s` : "-voice";
    const converted = new File([wavBlob], `${baseName}${suffix}.wav`, { type: "audio/wav" });

    // An already-compressed upload (mp3/m4a) can be smaller than any WAV, so
    // only take the conversion when it actually helps and nothing was cut.
    if (!trimmed && file.size <= converted.size) return { file, trimmed: false };
    return { file: converted, trimmed };
  } finally {
    ctx.close();
  }
}

function encodeWav(audioBuffer) {
  const numChannels = audioBuffer.numberOfChannels;
  const sampleRate = audioBuffer.sampleRate;
  const numSamples = audioBuffer.length;
  const blockAlign = numChannels * 2;
  const dataSize = numSamples * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  function writeStr(offset, str) {
    for (let i = 0; i < str.length; i += 1) view.setUint8(offset + i, str.charCodeAt(i));
  }

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);

  const channels = [];
  for (let ch = 0; ch < numChannels; ch += 1) channels.push(audioBuffer.getChannelData(ch));

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const sample = Math.max(-1, Math.min(1, channels[ch][i]));
      view.setInt16(offset, sample * (sample < 0 ? 0x8000 : 0x7fff), true);
      offset += 2;
    }
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * Trims the file already sitting in a voice input and returns the file to
 * preview, swapping the trimmed clip into the input so the upload uses it.
 *
 * decodeAudioData rejects on any codec the browser cannot handle, and both
 * callers run this from a change handler with nothing catching it. Left
 * unhandled, picking such a file silently did nothing: no preview, no message,
 * and the previous file's waveform still on screen. A failure here keeps the
 * original file and says so.
 */
async function prepareVoiceUpload(input, { maxSeconds, sourceFile } = {}) {
  // sourceFile lets the caller re-derive from the user's untouched pick: a clip
  // already cut to 30s cannot be grown back when they switch to 60s.
  const rawFile = sourceFile ?? input.files?.[0] ?? null;
  if (!rawFile) return null;

  const limit = resolveMaxSeconds(maxSeconds);
  try {
    const { file, trimmed } = await trimVoiceSample(rawFile, limit);

    // Swap whenever the file changed, not only when it was trimmed. Every
    // consumer reads input.files, so a downsample that is not written back here
    // is simply discarded -- which is how full-rate stereo clips under 15s were
    // still reaching the request and pushing it past Vercel's body limit.
    if (file !== rawFile) {
      const transfer = new DataTransfer();
      transfer.items.add(file);
      input.files = transfer.files;
    }

    // Only trimming is worth telling the user about; the format change is not
    // something they chose or need to act on.
    if (trimmed) showToast(`Voice sample trimmed to the first ${limit} seconds.`);
    return file;
  } catch (error) {
    console.warn("Could not trim voice sample:", error);
    showToast("Could not read that audio file, so it will be uploaded untrimmed.", true);
    return rawFile;
  }
}

export {
  trimVoiceSample,
  prepareVoiceUpload,
  encodeWav,
  resolveMaxSeconds,
  ALLOWED_DURATIONS_SEC,
  MAX_DURATION_SEC,
  TARGET_SAMPLE_RATE,
};
