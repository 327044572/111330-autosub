'use strict';

/**
 * Multi-engine Speech-to-Text integration:
 * 1. Local VAD-only (handled directly via wav_vad.js, zero network / zero model download)
 * 2. Local Whisper CLI auto-detection & execution (whisper-cli / whisper / faster-whisper / whisper-ctranslate2)
 * 3. OpenAI-compatible /v1/audio/transcriptions HTTP multipart upload (SiliconFlow / Groq / OpenAI / self-hosted)
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { sliceWavBuffer } = require('./wav_vad');
const { parseSrt, normalizeCues } = require('./subtitle_io');

const API_PRESETS = {
  siliconflow: {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow（免费额度友好）',
    url: 'https://api.siliconflow.cn/v1/audio/transcriptions',
    model: 'FunAudioLLM/SenseVoiceSmall'
  },
  groq: {
    id: 'groq',
    label: 'Groq Whisper（极速免费额度）',
    url: 'https://api.groq.com/openai/v1/audio/transcriptions',
    model: 'whisper-large-v3-turbo'
  },
  openai: {
    id: 'openai',
    label: 'OpenAI 官方 / 兼容中转',
    url: 'https://api.openai.com/v1/audio/transcriptions',
    model: 'whisper-1'
  },
  local: {
    id: 'local',
    label: '自建本地 Whisper API（Faster-Whisper-Server 等）',
    url: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    model: 'Systran/faster-whisper-small'
  }
};

const WHISPER_CLI_CANDIDATES = [
  { name: 'whisper-cli', kind: 'whisper_cpp' },
  { name: 'whisper-cpp', kind: 'whisper_cpp' },
  { name: 'faster-whisper-xxl', kind: 'faster_whisper' },
  { name: 'faster-whisper', kind: 'faster_whisper' },
  { name: 'whisper-ctranslate2', kind: 'python_whisper' },
  { name: 'whisper', kind: 'python_whisper' }
];

function classifyWhisperKind(binPath) {
  const base = path.basename(String(binPath || '')).toLowerCase();
  if (base.includes('whisper-cli') || base.includes('whisper-cpp') || base === 'main.exe') return 'whisper_cpp';
  if (base.includes('faster-whisper')) return 'faster_whisper';
  return 'python_whisper';
}

function probeCommand(cmdName) {
  const finder = process.platform === 'win32' ? 'where' : 'which';
  try {
    const r = spawnSync(finder, [cmdName], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 4000
    });
    if (r.status === 0 && r.stdout) {
      const list = String(r.stdout).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      for (const item of list) {
        if (fs.existsSync(item)) return item;
      }
    }
  } catch (e) { /* ignore */ }
  return '';
}

/**
 * Auto-detect locally installed whisper / whisper-cli / faster-whisper CLIs.
 */
function detectLocalWhisper(customBin) {
  const engines = [];
  const seen = new Set();

  const custom = String(customBin || '').trim();
  if (custom && fs.existsSync(custom)) {
    const abs = path.resolve(custom);
    seen.add(abs.toLowerCase());
    engines.push({
      name: path.basename(abs),
      path: abs,
      kind: classifyWhisperKind(abs),
      custom: true
    });
  }

  for (const cand of WHISPER_CLI_CANDIDATES) {
    const found = probeCommand(cand.name);
    if (!found) continue;
    const key = path.resolve(found).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    engines.push({
      name: cand.name,
      path: found,
      kind: cand.kind,
      custom: false
    });
  }

  return {
    available: engines.length > 0,
    preferred: engines[0] || null,
    engines
  };
}

/**
 * Build CLI arguments for local whisper.cpp or Python whisper / faster-whisper.
 */
function buildLocalWhisperArgs(opts) {
  const kind = String(opts.kind || 'python_whisper');
  const wavPath = String(opts.wavPath);
  const outDir = String(opts.outDir);
  const outBase = path.join(outDir, 'whisper_out');
  const language = String(opts.language || '').trim();
  const model = String(opts.model || '').trim();

  if (kind === 'whisper_cpp') {
    const args = ['-f', wavPath, '-osrt', '-of', outBase];
    if (language && language !== 'auto') args.push('-l', language);
    if (model) args.push('-m', model);
    return { args, expectedSrt: `${outBase}.srt` };
  }

  // Python whisper / faster-whisper / whisper-ctranslate2
  const args = [wavPath, '--output_format', 'srt', '--output_dir', outDir];
  if (language && language !== 'auto') args.push('--language', language);
  if (model) args.push('--model', model);
  const stem = path.basename(wavPath, path.extname(wavPath));
  return { args, expectedSrt: path.join(outDir, `${stem}.srt`) };
}

function runLocalWhisper(opts) {
  const bin = String((opts && opts.bin) || '').trim();
  if (!bin || !fs.existsSync(bin)) {
    return Promise.reject(Object.assign(
      new Error('未找到可用的本机 Whisper 命令行程序，请在设置中指定路径或改用本地智能打轴 / API 识别'),
      { code: 'WHISPER_NOT_FOUND' }
    ));
  }
  const outDir = String(opts.outDir);
  fs.mkdirSync(outDir, { recursive: true });
  const kind = opts.kind || classifyWhisperKind(bin);
  const { args, expectedSrt } = buildLocalWhisperArgs({
    kind,
    wavPath: opts.wavPath,
    outDir,
    language: opts.language,
    model: opts.model
  });

  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) {
      reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      return;
    }

    const child = spawn(bin, args, {
      cwd: outDir,
      windowsHide: true,
      env: Object.assign({}, process.env, { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }),
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stderr = '';
    let aborted = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill('SIGKILL'); } catch (e) { /* ignore */ }
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
      if (typeof opts.onProgress === 'function') opts.onProgress(chunk);
    });

    child.on('error', (err) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      reject(new Error(`启动本机 Whisper 失败：${err.message}`));
    });

    child.on('close', (code) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (aborted) {
        reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
        return;
      }
      if (code !== 0) {
        const tail = stderr.trim().split(/\r?\n/).slice(-3).join(' | ').slice(0, 300);
        reject(new Error(`本机 Whisper 执行失败（退出码 ${code}）${tail ? '：' + tail : ''}`));
        return;
      }

      let srtFile = expectedSrt;
      if (!fs.existsSync(srtFile)) {
        const fallback = fs.readdirSync(outDir).find((f) => f.toLowerCase().endsWith('.srt'));
        if (fallback) srtFile = path.join(outDir, fallback);
      }
      if (!fs.existsSync(srtFile)) {
        reject(new Error('本机 Whisper 执行完成但未生成 SRT 字幕文件'));
        return;
      }
      const cues = parseSrt(fs.readFileSync(srtFile, 'utf8'));
      resolve({ cues, srtPath: srtFile, engine: path.basename(bin) });
    });
  });
}

/**
 * Build an RFC 7578 multipart/form-data payload in pure Node Buffer (zero external deps).
 */
function buildMultipartBody(fields, fileField) {
  const boundary = `----AutoSubBoundary${crypto.randomBytes(10).toString('hex')}`;
  const chunks = [];

  for (const [key, value] of Object.entries(fields || {})) {
    if (value === undefined || value === null || value === '') continue;
    chunks.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${key}"\r\n\r\n` +
      `${String(value)}\r\n`,
      'utf8'
    ));
  }

  if (fileField && fileField.buffer) {
    const filename = String(fileField.filename || 'segment.wav').replace(/["\r\n]/g, '_');
    const mime = String(fileField.contentType || 'audio/wav');
    chunks.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fileField.name || 'file'}"; filename="${filename}"\r\n` +
      `Content-Type: ${mime}\r\n\r\n`,
      'utf8'
    ));
    chunks.push(fileField.buffer);
    chunks.push(Buffer.from('\r\n', 'utf8'));
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(chunks)
  };
}

function validateApiUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) throw new Error('请先在设置中填写语音识别 API 接口地址');
  let parsed;
  try {
    parsed = new URL(s);
  } catch (e) {
    throw new Error('语音识别 API 接口地址格式不正确');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('语音识别 API 接口仅支持 http:// 或 https://');
  }
  return parsed;
}

/**
 * Send a single WAV audio buffer to an OpenAI-compatible /v1/audio/transcriptions endpoint.
 */
function postTranscriptionRequest(opts) {
  const parsed = validateApiUrl(opts.apiUrl);
  const fields = {
    model: String(opts.model || 'whisper-1').trim(),
    response_format: String(opts.responseFormat || 'json')
  };
  if (opts.language && opts.language !== 'auto') fields.language = String(opts.language).trim();
  if (opts.prompt) fields.prompt = String(opts.prompt).trim();

  const mp = buildMultipartBody(fields, {
    name: 'file',
    filename: opts.filename || 'audio.wav',
    contentType: 'audio/wav',
    buffer: opts.wavBuffer
  });

  const headers = {
    'Content-Type': mp.contentType,
    'Content-Length': mp.body.length,
    Accept: 'application/json, text/plain, */*'
  };
  const apiKey = String(opts.apiKey || '').trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const timeoutMs = Math.max(5000, Number(opts.timeoutMs) || 60000);

  return new Promise((resolve, reject) => {
    if (opts.signal && opts.signal.aborted) {
      reject(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
      return;
    }

    const client = parsed.protocol === 'https:' ? https : http;
    const req = client.request(parsed, { method: 'POST', headers }, (res) => {
      const bufs = [];
      res.on('data', (d) => bufs.push(d));
      res.on('end', () => {
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        const text = Buffer.concat(bufs).toString('utf8');
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          let detail = text.slice(0, 240);
          try {
            const j = JSON.parse(text);
            detail = (j.error && j.error.message) || j.message || detail;
          } catch (e) { /* keep raw snippet */ }
          reject(new Error(`语音识别接口返回 HTTP ${status}：${detail || '请求失败'}`));
          return;
        }
        try {
          const json = JSON.parse(text);
          resolve({ status, json, text: String(json.text || '').trim() });
        } catch (e) {
          resolve({ status, json: null, text: text.trim() });
        }
      });
    });

    const onAbort = () => {
      req.destroy(Object.assign(new Error('已取消'), { code: 'ABORTED' }));
    };
    if (opts.signal) opts.signal.addEventListener('abort', onAbort, { once: true });

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`语音识别接口请求超时（>${Math.round(timeoutMs / 1000)} 秒）`));
    });
    req.on('error', (err) => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err && err.code === 'ABORTED') reject(err);
      else reject(new Error(`无法连接语音识别接口：${err.message}`));
    });
    req.write(mp.body);
    req.end();
  });
}

/**
 * Transcribe detected VAD speech segments using an OpenAI-compatible /v1/audio/transcriptions API.
 * Slices each segment cleanly in memory from the decoded 16kHz mono PCM WAV and fills cue.text.
 */
async function transcribeSegmentsViaApi(wav, segments, options) {
  const o = options || {};
  validateApiUrl(o.apiUrl);
  const list = normalizeCues(segments || []);
  const results = [];

  for (let i = 0; i < list.length; i++) {
    if (o.signal && o.signal.aborted) {
      throw Object.assign(new Error('已取消'), { code: 'ABORTED' });
    }
    const seg = list[i];
    if (typeof o.onProgress === 'function') {
      o.onProgress({ index: i + 1, total: list.length, percent: Math.round((i / Math.max(1, list.length)) * 100) });
    }
    const wavBuf = sliceWavBuffer(wav, seg.startMs, seg.endMs);
    const resp = await postTranscriptionRequest({
      apiUrl: o.apiUrl,
      apiKey: o.apiKey,
      model: o.model,
      language: o.language,
      prompt: o.prompt,
      responseFormat: 'json',
      filename: `seg_${String(i + 1).padStart(4, '0')}.wav`,
      wavBuffer: wavBuf,
      timeoutMs: o.timeoutMs,
      signal: o.signal
    });
    results.push(Object.assign({}, seg, { text: resp.text || seg.text || '' }));
  }

  if (typeof o.onProgress === 'function') {
    o.onProgress({ index: list.length, total: list.length, percent: 100 });
  }
  return normalizeCues(results);
}

module.exports = {
  API_PRESETS,
  detectLocalWhisper,
  buildLocalWhisperArgs,
  runLocalWhisper,
  buildMultipartBody,
  postTranscriptionRequest,
  transcribeSegmentsViaApi
};
