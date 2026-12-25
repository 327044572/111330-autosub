'use strict';

/**
 * FFmpeg command builders for Video/Audio Subtitle Studio:
 * - Extract 16kHz mono 16-bit PCM WAV for VAD & STT
 * - Windows-safe filtergraph path escaping for `-vf ass=...`
 * - Lossless soft-subtitle muxing (MP4 mov_text / MKV srt|ass)
 * - Styled ASS hard-subtitle burn-in
 * - Subtitle stream probe helper
 */

const path = require('path');

/**
 * Escape a filesystem path for FFmpeg's libass filter: `ass=filename='...'`.
 *
 * FFmpeg parses filtergraph options in two passes (filtergraph -> filter options):
 * 1. Convert `\` to `/` so Windows separators are never consumed as escape chars.
 * 2. Escape `:` as `\:` (for Windows drive letters `C:/...` -> `C\:/...`) and `'` as `'\\''`.
 * 3. Wrap the escaped path in single quotes `'...'` so spaces, brackets, commas, semicolons,
 *    and CJK characters pass through Level 1 intact while `\:` protects the drive colon in Level 2.
 */
function escapeFilterPath(filePath) {
  const normalized = path.resolve(String(filePath || '')).replace(/\\/g, '/');
  const escaped = normalized
    .replace(/\\/g, '\\\\')
    .replace(/:/g, '\\:')
    .replace(/'/g, "'\\\\''");
  return `'${escaped}'`;
}

/**
 * Extract 16kHz mono 16-bit PCM WAV for pure-JS VAD and Whisper STT.
 */
function buildExtractWavArgs(inputPath, outWavPath) {
  return [
    '-i', String(inputPath),
    '-vn',
    '-acodec', 'pcm_s16le',
    '-ar', '16000',
    '-ac', '1',
    String(outWavPath)
  ];
}

/**
 * Lossless soft-subtitle muxing:
 * - container 'mp4' (or .mp4/.mov): `-c copy -c:s mov_text`
 * - container 'mkv' (or .mkv): `-c copy -c:s ass|srt`
 */
function buildSoftSubMuxArgs(opts) {
  const videoInput = String(opts.videoInput);
  const subInput = String(opts.subInput);
  const outputPath = String(opts.outputPath);
  const container = String(opts.container || path.extname(outputPath).replace(/^\./, '') || 'mp4').toLowerCase();
  const subExt = path.extname(subInput).toLowerCase();
  const lang = String(opts.language || 'zho').replace(/[^a-zA-Z0-9_-]/g, '') || 'zho';
  const title = String(opts.title || '中文/默认字幕').replace(/[\r\n]/g, ' ');

  const isMkv = container === 'mkv';
  const subCodec = isMkv ? (subExt === '.ass' || subExt === '.ssa' ? 'ass' : 'srt') : 'mov_text';

  const args = [
    '-i', videoInput,
    '-i', subInput,
    '-map', '0:v?',
    '-map', '0:a?',
    '-map', '1:0',
    '-c', 'copy',
    '-c:s', subCodec,
    '-metadata:s:s:0', `language=${lang}`,
    '-metadata:s:s:0', `title=${title}`
  ];

  if (!isMkv) {
    args.push('-movflags', '+faststart');
  }
  args.push(outputPath);
  return args;
}

/**
 * Hard-subtitle burn-in via standard `.ass` file and `-vf ass=filename=...`.
 */
function buildHardSubBurnArgs(opts) {
  const videoInput = String(opts.videoInput);
  const assPath = String(opts.assPath);
  const outputPath = String(opts.outputPath);
  const crf = Math.max(14, Math.min(32, Math.round(Number(opts.crf) || 20)));
  const validPresets = new Set(['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow']);
  const preset = validPresets.has(String(opts.preset || '')) ? String(opts.preset) : 'veryfast';
  const audioBitrate = String(opts.audioBitrate || '160k');

  const escaped = escapeFilterPath(assPath);
  const filterExpr = `ass=filename=${escaped}`;

  return [
    '-i', videoInput,
    '-vf', filterExpr,
    '-c:v', 'libx264',
    '-preset', preset,
    '-crf', String(crf),
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', audioBitrate,
    '-movflags', '+faststart',
    outputPath
  ];
}

/**
 * Parse subtitle stream presence from `ffmpeg -i <file>` stderr.
 */
function parseSubtitleStreams(stderrText) {
  const lines = String(stderrText || '').split(/\r?\n/);
  const streams = [];
  for (const line of lines) {
    const m = /Stream #(\d+:\d+)(?:\[[^\]]*\])?(?:\(([^)]*)\))?:\s*Subtitle:\s*([^\n]+)/i.exec(line);
    if (m) {
      streams.push({
        id: m[1],
        language: m[2] || '',
        codec: (m[3].trim().split(/[\s,]/)[0] || '').toLowerCase(),
        raw: m[3].trim()
      });
    }
  }
  return streams;
}

module.exports = {
  escapeFilterPath,
  buildExtractWavArgs,
  buildSoftSubMuxArgs,
  buildHardSubBurnArgs,
  parseSubtitleStreams
};
