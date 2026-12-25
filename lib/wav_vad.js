'use strict';

/**
 * Pure-JS 16kHz PCM WAV decoder, WAV segment slicer, and Energy + Zero-Crossing-Rate (ZCR) VAD.
 * Works 100% offline with zero native addons or external model downloads.
 */

const fs = require('fs');

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * Parse a PCM / IEEE-Float WAV buffer into normalized mono Float32Array samples in [-1, 1].
 * Dynamically walks RIFF chunks so FFmpeg LIST/INFO metadata chunks never break parsing.
 */
function parsePcmWav(input) {
  const buf = Buffer.isBuffer(input) ? input : fs.readFileSync(String(input));
  if (buf.length < 44) throw new Error('WAV 文件过小或格式不完整');
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是有效的 RIFF/WAVE 音频文件');
  }

  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  let pos = 12;
  while (pos + 8 <= buf.length) {
    const chunkId = buf.toString('ascii', pos, pos + 4);
    const chunkSize = buf.readUInt32LE(pos + 4);
    const bodyStart = pos + 8;
    if (chunkId === 'fmt ') {
      if (bodyStart + 16 > buf.length) throw new Error('WAV fmt 块损坏');
      audioFormat = buf.readUInt16LE(bodyStart);
      numChannels = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buf.length - bodyStart);
      break;
    }
    pos = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (!sampleRate || !numChannels || !bitsPerSample) {
    throw new Error('WAV 缺少有效的 fmt 音频头');
  }
  if (dataOffset < 0) {
    throw new Error('WAV 缺少 data 音频数据块');
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    throw new Error(`不支持的 WAV 编码格式: ${audioFormat}（仅支持 PCM / IEEE Float）`);
  }

  const bytesPerSample = bitsPerSample / 8;
  const frameBytes = bytesPerSample * numChannels;
  const sampleCount = Math.floor(dataSize / frameBytes);
  const samples = new Float32Array(sampleCount);

  for (let i = 0; i < sampleCount; i++) {
    let sum = 0;
    const base = dataOffset + i * frameBytes;
    for (let ch = 0; ch < numChannels; ch++) {
      const off = base + ch * bytesPerSample;
      let val = 0;
      if (audioFormat === 3 && bitsPerSample === 32) {
        val = buf.readFloatLE(off);
      } else if (bitsPerSample === 16) {
        val = buf.readInt16LE(off) / 32768;
      } else if (bitsPerSample === 8) {
        val = (buf.readUInt8(off) - 128) / 128;
      } else if (bitsPerSample === 24) {
        const b0 = buf[off];
        const b1 = buf[off + 1];
        const b2 = buf[off + 2];
        let v = (b2 << 16) | (b1 << 8) | b0;
        if (v & 0x800000) v |= 0xff000000;
        val = v / 8388608;
      } else if (bitsPerSample === 32) {
        val = buf.readInt32LE(off) / 2147483648;
      }
      sum += val;
    }
    samples[i] = sum / numChannels;
  }

  const durationMs = Math.round((sampleCount / sampleRate) * 1000);
  return {
    sampleRate,
    numChannels,
    bitsPerSample,
    samples,
    durationMs
  };
}

/**
 * Encode a mono Float32Array slice [startMs, endMs] into a standard 16-bit PCM WAV Buffer.
 * Ideal for slicing VAD speech segments in memory before sending to STT APIs.
 */
function sliceWavBuffer(wav, startMs, endMs) {
  const sr = wav.sampleRate || 16000;
  const total = wav.samples.length;
  const startIdx = clamp(Math.floor((Number(startMs) / 1000) * sr), 0, total);
  const endIdx = clamp(Math.ceil((Number(endMs) / 1000) * sr), startIdx, total);
  const count = Math.max(0, endIdx - startIdx);
  const dataBytes = count * 2;
  const out = Buffer.alloc(44 + dataBytes);

  out.write('RIFF', 0, 4, 'ascii');
  out.writeUInt32LE(36 + dataBytes, 4);
  out.write('WAVE', 8, 4, 'ascii');
  out.write('fmt ', 12, 4, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20); // PCM
  out.writeUInt16LE(1, 22); // mono
  out.writeUInt32LE(sr, 24);
  out.writeUInt32LE(sr * 2, 28); // byteRate
  out.writeUInt16LE(2, 32); // blockAlign
  out.writeUInt16LE(16, 34); // bitsPerSample
  out.write('data', 36, 4, 'ascii');
  out.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < count; i++) {
    const s = clamp(wav.samples[startIdx + i], -1, 1);
    const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
    out.writeInt16LE(clamp(v, -32768, 32767), 44 + i * 2);
  }
  return out;
}

function rmsToDb(rms) {
  if (!Number.isFinite(rms) || rms <= 1e-7) return -100;
  return Number((20 * Math.log10(rms)).toFixed(2));
}

/**
 * Pure-JS Energy (RMS) + Zero-Crossing-Rate (ZCR) Voice Activity Detection.
 *
 * Options:
 * - frameMs: analysis frame size in ms (default 20)
 * - hopMs: analysis hop size in ms (default 10)
 * - silenceDb: energy threshold in dBFS (default -34, range -60..-10)
 * - minZcr: lower ZCR bound to reject DC offset / sub-bass rumble (default 0.004)
 * - maxZcr: upper ZCR bound to reject pure high-frequency hiss (default 0.48)
 * - minSilenceMs: silence shorter than this bridges adjacent active regions (default 300)
 * - minCueMs: drop regions shorter than this (default 300)
 * - maxCueMs: split long continuous speech near local energy valleys (default 7000)
 * - padMs: expand detected cue boundaries by padMs on both sides (default 60)
 */
function detectSpeechSegments(wavOrBuf, options) {
  const wav = wavOrBuf && wavOrBuf.samples ? wavOrBuf : parsePcmWav(wavOrBuf);
  const o = options || {};
  const sr = wav.sampleRate;
  const samples = wav.samples;
  const durationMs = wav.durationMs;

  const frameMs = clamp(Number(o.frameMs) || 20, 10, 100);
  const hopMs = clamp(Number(o.hopMs) || 10, 5, frameMs);
  const silenceDb = clamp(o.silenceDb !== undefined ? Number(o.silenceDb) : -34, -65, -6);
  const minZcr = clamp(o.minZcr !== undefined ? Number(o.minZcr) : 0.004, 0, 0.2);
  const maxZcr = clamp(o.maxZcr !== undefined ? Number(o.maxZcr) : 0.48, 0.2, 1.0);
  const minSilenceMs = clamp(o.minSilenceMs !== undefined ? Number(o.minSilenceMs) : 300, 50, 3000);
  const minCueMs = clamp(o.minCueMs !== undefined ? Number(o.minCueMs) : 300, 80, 5000);
  const maxCueMs = clamp(o.maxCueMs !== undefined ? Number(o.maxCueMs) : 7000, Math.max(1000, minCueMs + 200), 30000);
  const padMs = clamp(o.padMs !== undefined ? Number(o.padMs) : 60, 0, 500);

  const frameLen = Math.max(16, Math.round((sr * frameMs) / 1000));
  const hopLen = Math.max(8, Math.round((sr * hopMs) / 1000));

  if (samples.length < frameLen) {
    return {
      segments: [],
      stats: { durationMs, speechMs: 0, speechRatio: 0, segmentCount: 0, peakDb: -100, silenceDb }
    };
  }

  const numFrames = Math.floor((samples.length - frameLen) / hopLen) + 1;
  const frameRms = new Float32Array(numFrames);
  const frameZcr = new Float32Array(numFrames);
  let peakRms = 0;

  for (let f = 0; f < numFrames; f++) {
    const start = f * hopLen;
    let sumSq = 0;
    let zc = 0;
    let prev = samples[start];
    sumSq += prev * prev;
    for (let i = 1; i < frameLen; i++) {
      const cur = samples[start + i];
      sumSq += cur * cur;
      if ((prev >= 0 && cur < 0) || (prev < 0 && cur >= 0)) zc++;
      prev = cur;
    }
    const rms = Math.sqrt(sumSq / frameLen);
    frameRms[f] = rms;
    frameZcr[f] = zc / (frameLen - 1);
    if (rms > peakRms) peakRms = rms;
  }

  const rmsThresh = Math.pow(10, silenceDb / 20);
  const softThresh = rmsThresh * 0.65;

  // Classify each frame with energy + ZCR + 1-pass hysteresis
  const active = new Uint8Array(numFrames);
  for (let f = 0; f < numFrames; f++) {
    const rms = frameRms[f];
    const zcr = frameZcr[f];
    const zcrOk = zcr >= minZcr && zcr <= maxZcr;
    if (rms >= rmsThresh && zcrOk) {
      active[f] = 2; // strong speech
    } else if (rms >= softThresh && zcr >= minZcr * 2 && zcr <= maxZcr) {
      active[f] = 1; // possible edge / unvoiced consonant
    }
  }

  // Promote soft frames adjacent to strong speech
  for (let f = 1; f < numFrames; f++) {
    if (active[f] === 1 && active[f - 1] === 2) active[f] = 2;
  }
  for (let f = numFrames - 2; f >= 0; f--) {
    if (active[f] === 1 && active[f + 1] === 2) active[f] = 2;
  }

  // Bridge short silence gaps (< minSilenceMs)
  const minSilenceFrames = Math.max(1, Math.round(minSilenceMs / hopMs));
  let f = 0;
  while (f < numFrames) {
    if (active[f] === 2) {
      f++;
      continue;
    }
    const gapStart = f;
    while (f < numFrames && active[f] !== 2) f++;
    const gapEnd = f;
    if (gapStart > 0 && gapEnd < numFrames && (gapEnd - gapStart) < minSilenceFrames) {
      for (let k = gapStart; k < gapEnd; k++) active[k] = 2;
    }
  }

  // Extract contiguous regions
  const rawRegions = [];
  f = 0;
  while (f < numFrames) {
    if (active[f] !== 2) {
      f++;
      continue;
    }
    const segStart = f;
    while (f < numFrames && active[f] === 2) f++;
    const segEnd = f;
    const startMs = Math.round(segStart * hopMs);
    const endMs = Math.min(durationMs, Math.round((segEnd - 1) * hopMs + frameMs));
    if (endMs - startMs >= minCueMs) {
      rawRegions.push({ startFrame: segStart, endFrame: segEnd, startMs, endMs });
    }
  }

  // Split regions longer than maxCueMs at lowest-energy valley near target boundary
  const splitRegions = [];
  for (const reg of rawRegions) {
    let curStartFrame = reg.startFrame;
    const endFrame = reg.endFrame;
    while (true) {
      const curStartMs = Math.round(curStartFrame * hopMs);
      const curEndMs = Math.min(durationMs, Math.round((endFrame - 1) * hopMs + frameMs));
      if (curEndMs - curStartMs <= maxCueMs) {
        if (curEndMs - curStartMs >= minCueMs) {
          splitRegions.push({ startFrame: curStartFrame, endFrame, startMs: curStartMs, endMs: curEndMs });
        }
        break;
      }
      const targetFrames = Math.max(2, Math.round(maxCueMs / hopMs));
      const minSplitFrame = curStartFrame + Math.max(2, Math.round(targetFrames * 0.55));
      const maxSplitFrame = Math.min(endFrame - Math.max(2, Math.round(minCueMs / hopMs)), curStartFrame + targetFrames);
      let splitAt = Math.min(endFrame - 1, curStartFrame + targetFrames);
      if (minSplitFrame < maxSplitFrame) {
        let bestRms = Infinity;
        for (let k = minSplitFrame; k <= maxSplitFrame; k++) {
          if (frameRms[k] < bestRms) {
            bestRms = frameRms[k];
            splitAt = k;
          }
        }
      }
      if (splitAt <= curStartFrame || splitAt >= endFrame) {
        splitRegions.push({ startFrame: curStartFrame, endFrame, startMs: curStartMs, endMs: curEndMs });
        break;
      }
      const pieceEndMs = Math.min(durationMs, Math.round(splitAt * hopMs));
      splitRegions.push({ startFrame: curStartFrame, endFrame: splitAt, startMs: curStartMs, endMs: pieceEndMs });
      curStartFrame = splitAt;
    }
  }

  // Apply padding without overlapping neighbors & compute per-segment metrics
  const segments = splitRegions.map((reg, idx) => {
    const prevEnd = idx > 0 ? splitRegions[idx - 1].endMs : 0;
    const nextStart = idx + 1 < splitRegions.length ? splitRegions[idx + 1].startMs : durationMs;
    const paddedStart = Math.max(prevEnd, Math.max(0, reg.startMs - padMs));
    const paddedEnd = Math.min(nextStart, Math.min(durationMs, reg.endMs + padMs));
    const startMs = Math.round(paddedStart);
    const endMs = Math.max(startMs + 50, Math.round(paddedEnd));

    let sumRms = 0;
    let sumZcr = 0;
    let count = 0;
    for (let k = reg.startFrame; k < reg.endFrame && k < numFrames; k++) {
      sumRms += frameRms[k];
      sumZcr += frameZcr[k];
      count++;
    }
    const avgRms = count > 0 ? sumRms / count : 0;
    const avgZcr = count > 0 ? sumZcr / count : 0;

    return {
      id: `cue_${idx + 1}`,
      index: idx + 1,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      rmsDb: rmsToDb(avgRms),
      avgZcr: Number(avgZcr.toFixed(4)),
      text: ''
    };
  });

  // Resolve any slight overlap caused by padding
  for (let i = 1; i < segments.length; i++) {
    if (segments[i].startMs < segments[i - 1].endMs) {
      const mid = Math.round((segments[i - 1].endMs + segments[i].startMs) / 2);
      segments[i - 1].endMs = Math.max(segments[i - 1].startMs + 50, mid);
      segments[i - 1].durationMs = segments[i - 1].endMs - segments[i - 1].startMs;
      segments[i].startMs = Math.min(segments[i].endMs - 50, segments[i - 1].endMs);
      segments[i].durationMs = segments[i].endMs - segments[i].startMs;
    }
  }

  const speechMs = segments.reduce((acc, s) => acc + s.durationMs, 0);
  return {
    segments,
    stats: {
      durationMs,
      speechMs,
      speechRatio: durationMs > 0 ? Number((speechMs / durationMs).toFixed(4)) : 0,
      segmentCount: segments.length,
      peakDb: rmsToDb(peakRms),
      silenceDb
    }
  };
}

module.exports = {
  parsePcmWav,
  sliceWavBuffer,
  detectSpeechSegments,
  rmsToDb
};
