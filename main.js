'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('./kit/main/app');
const util = require('./kit/main/util');
const wavVad = require('./lib/wav_vad');
const subIo = require('./lib/subtitle_io');
const stt = require('./lib/stt_engines');
const ffSub = require('./lib/ffmpeg_sub');

const TOOL_NAME = 'ffmpeg';
const OUTPUT_SUBDIR = '视频自动转字幕工坊';

let app = null;
let workspaceState = {
  mediaPath: '',
  mediaInfo: null,
  cues: [],
  lastStats: null
};

function effectiveOutputDir() {
  const custom = String(app.settings.get('outputDir') || '').trim();
  if (custom && path.isAbsolute(custom)) return path.resolve(custom);
  return path.join(app.downloadDir(), OUTPUT_SUBDIR);
}

async function ffmpegStatus() {
  let st;
  try {
    st = await app.tools.status(TOOL_NAME, { marketUrl: null });
  } catch (e) {
    return {
      ready: false,
      version: '',
      path: '',
      state: 'error',
      reason: 'ERROR',
      minVersion: '',
      error: String((e && e.message) || e)
    };
  }
  const ready = !!(st && st.state === 'ready' && st.path && fs.existsSync(st.path));
  return {
    ready,
    version: (st && st.installedVersion) || '',
    path: ready ? st.path : '',
    state: (st && st.state) || 'missing',
    reason: ready ? '' : (st && st.state === 'outdated' ? 'VERSION_TOO_LOW' : 'MISSING'),
    minVersion: (st && st.minVersion) || '',
    error: (st && st.error) || ''
  };
}

async function requireFfmpegPath() {
  const st = await ffmpegStatus();
  if (st.ready) return st.path;
  if (st.reason === 'VERSION_TOO_LOW') {
    throw Object.assign(
      new Error(`组件 ffmpeg 版本过低（本机 ${st.version}${st.minVersion ? `，最低要求 ${st.minVersion}` : ''}），请到组件市场更新`),
      { code: 'TOOL_MISSING', toolName: TOOL_NAME, reason: 'VERSION_TOO_LOW', installedVersion: st.version, minVersion: st.minVersion }
    );
  }
  throw Object.assign(new Error('需要组件市场的 ffmpeg 才能提取音轨与压制字幕'), {
    code: 'TOOL_MISSING',
    toolName: TOOL_NAME
  });
}

function resolveOutFile(dir, desiredName, conflict) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, desiredName);
  if (!fs.existsSync(target)) return { path: target, skip: false };
  if (conflict === 'skip') return { path: target, skip: true };
  if (conflict === 'overwrite') return { path: target, skip: false };
  return { path: util.uniquePath(dir, desiredName), skip: false };
}

function styleFromSettingsAndPayload(payload) {
  const s = app.settings.all();
  const p = payload && typeof payload === 'object' ? payload : {};
  return {
    fontName: String(p.fontName || s.fontName || 'Microsoft YaHei'),
    fontSize: Number(p.fontSize !== undefined ? p.fontSize : s.fontSize) || 54,
    primaryColor: String(p.primaryColor || s.primaryColor || '#FFFFFF'),
    secondaryColor: String(p.secondaryColor || s.secondaryColor || '#FDE047'),
    outlineColor: String(p.outlineColor || s.outlineColor || '#000000'),
    backColor: String(p.backColor || s.backColor || '#000000'),
    backOpacity: Number(p.backOpacity !== undefined ? p.backOpacity : s.backOpacity),
    borderStyle: Number(p.borderStyle !== undefined ? p.borderStyle : s.borderStyle) === 3 ? 3 : 1,
    outline: Number(p.outline !== undefined ? p.outline : s.outline),
    shadow: Number(p.shadow !== undefined ? p.shadow : s.shadow),
    bold: p.bold !== undefined ? !!p.bold : !!s.bold,
    alignment: Number(p.alignment !== undefined ? p.alignment : s.alignment) || 2,
    marginV: Number(p.marginV !== undefined ? p.marginV : s.marginV) || 44
  };
}

async function probeMedia(filePath) {
  const target = String(filePath || '').trim();
  if (!target || !fs.existsSync(target)) throw util.userError('请选择存在的视频或音频文件');
  const bin = await requireFfmpegPath();
  const info = await app.media.probe(target, { bin });
  const raw = await app.media.run('ffmpeg', ['-hide_banner', '-nostdin', '-i', target], {
    bin,
    okCodes: [0, 1],
    collect: true
  });
  const stat = fs.statSync(target);
  const meta = Object.assign({}, info, {
    path: target,
    name: path.basename(target),
    size: stat.size,
    subtitles: ffSub.parseSubtitleStreams(raw.stderr)
  });
  workspaceState.mediaPath = target;
  workspaceState.mediaInfo = meta;
  return meta;
}

async function startTranscribeJob(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const mediaPath = String(p.mediaPath || workspaceState.mediaPath || '').trim();
  if (!mediaPath || !fs.existsSync(mediaPath)) {
    throw util.userError('请先选择有效的视频或音频文件');
  }

  const bin = await requireFfmpegPath();
  const s = app.settings.all();
  const engine = String(p.engine || 'vad_only');
  const vadOpts = {
    silenceDb: Number(p.silenceDb !== undefined ? p.silenceDb : s.silenceDb),
    minSilenceMs: Number(p.minSilenceMs !== undefined ? p.minSilenceMs : s.minSilenceMs),
    minCueMs: Number(p.minCueMs !== undefined ? p.minCueMs : s.minCueMs),
    maxCueMs: Number(p.maxCueMs !== undefined ? p.maxCueMs : s.maxCueMs),
    padMs: Number(p.padMs !== undefined ? p.padMs : s.padMs)
  };
  const conflict = String(p.conflict || s.conflict || 'suffix');
  const outDir = effectiveOutputDir();
  fs.mkdirSync(outDir, { recursive: true });

  if (engine === 'openai_api') {
    const apiUrl = String(p.apiUrl || s.apiUrl || '').trim();
    if (!apiUrl) throw util.userError('请先在「设置」页填写 OpenAI 兼容语音识别 API 地址');
  }

  const stem = util.sanitizeFilename(path.basename(mediaPath, path.extname(mediaPath)), 'media');
  const engineLabel = engine === 'local_whisper'
    ? '本机 Whisper 识别'
    : engine === 'openai_api'
      ? '兼容 API 识别'
      : '纯本地 VAD 智能打轴';

  const snap = app.jobs.start({
    title: `${engineLabel}：${path.basename(mediaPath)}`,
    kind: 'text',
    source: mediaPath,
    meta: { op: 'transcribe', engine }
  }, async (job) => {
    const workDir = path.join(app.tmpDir(), `autosub-tr-${job.id}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      job.update({ percent: 8, text: '探测媒体信息…' });
      const info = await app.media.probe(mediaPath, { bin, signal: job.signal });
      if (!info.hasAudio) throw util.userError('该媒体文件不包含音轨，无法打轴或识别');
      const duration = Number(info.duration) || 0;

      job.update({ percent: 18, text: 'FFmpeg 提取 16kHz 单声道 PCM 音频…' });
      const wavPath = path.join(workDir, 'audio_16k.wav');
      await app.media.ffmpeg(ffSub.buildExtractWavArgs(mediaPath, wavPath), {
        bin,
        duration,
        signal: job.signal,
        onProgress: (prog) => {
          if (prog && prog.percent !== null) {
            job.update({ percent: 18 + prog.percent * 0.27 });
          }
        }
      });

      let cues = [];
      let stats = null;

      if (engine === 'local_whisper') {
        job.update({ percent: 50, text: '调用本机 Whisper CLI 离线识别…' });
        const det = stt.detectLocalWhisper(s.whisperBin);
        if (!det.available || !det.preferred) {
          throw util.userError('未检测到本机 Whisper 命令行，请安装 whisper-cli / faster-whisper 或切换至本地智能打轴 / API 识别');
        }
        const wOut = path.join(workDir, 'whisper');
        const res = await stt.runLocalWhisper({
          bin: det.preferred.path,
          kind: det.preferred.kind,
          wavPath,
          outDir: wOut,
          language: String(p.language || s.whisperLanguage || 'zh'),
          model: String(p.whisperModel || s.whisperModel || ''),
          signal: job.signal
        });
        cues = res.cues;
        stats = {
          durationMs: Math.round(duration * 1000),
          segmentCount: cues.length,
          engine: res.engine
        };
      } else {
        job.update({ percent: 52, text: '纯 JS 能量 + 过零率 VAD 智能打轴分析中…' });
        const wav = wavVad.parsePcmWav(wavPath);
        const vadRes = wavVad.detectSpeechSegments(wav, vadOpts);
        stats = vadRes.stats;
        cues = vadRes.segments.map((seg, i) => Object.assign({}, seg, {
          text: engine === 'vad_only' ? `[语音片段 ${i + 1}]` : ''
        }));

        if (engine === 'openai_api') {
          if (!cues.length) {
            throw util.userError('当前阈值下未检测到有效语音段，请适当调低静音阈值（例如 -42 dBFS）后重试');
          }
          job.update({ percent: 62, text: `按 ${cues.length} 个语音段调用兼容 API 识别…` });
          cues = await stt.transcribeSegmentsViaApi(wav, cues, {
            apiUrl: String(p.apiUrl || s.apiUrl || '').trim(),
            apiKey: String(p.apiKey !== undefined ? p.apiKey : s.apiKey || '').trim(),
            model: String(p.apiModel || s.apiModel || 'whisper-1').trim(),
            language: String(p.apiLanguage || s.apiLanguage || 'zh').trim(),
            prompt: String(p.apiPrompt || s.apiPrompt || '').trim(),
            signal: job.signal,
            onProgress: (prog) => {
              job.update({
                percent: 62 + Math.round((prog.percent || 0) * 0.3),
                text: `正在识别语音段 ${prog.index} / ${prog.total}…`
              });
            }
          });
        }
      }

      // Optional: if user supplied scriptText alongside VAD, align immediately
      const inlineScript = String(p.scriptText || '').trim();
      if (inlineScript && cues.length) {
        cues = subIo.alignScriptToSegments(inlineScript, cues, {
          maxCharsPerLine: Number(p.maxCharsPerLine) || 26
        });
      }

      cues = subIo.normalizeCues(cues);
      workspaceState.mediaPath = mediaPath;
      workspaceState.mediaInfo = Object.assign({}, info, { path: mediaPath, name: path.basename(mediaPath) });
      workspaceState.cues = cues;
      workspaceState.lastStats = stats;

      const srtTarget = resolveOutFile(outDir, `${stem}.srt`, conflict);
      let srtPath = '';
      if (!srtTarget.skip && cues.length) {
        fs.writeFileSync(srtTarget.path, subIo.toSrt(cues), 'utf8');
        srtPath = srtTarget.path;
      }

      app.emit('cues-ready', { mediaPath, cues, stats, engine, srtPath });
      const size = srtPath && fs.existsSync(srtPath) ? fs.statSync(srtPath).size : 0;
      return {
        path: srtPath,
        dir: outDir,
        size,
        count: cues.length,
        engine,
        stats,
        cues
      };
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  });

  return { jobId: snap.id, dir: outDir };
}

async function startBurnJob(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const videoPath = String(p.videoPath || workspaceState.mediaPath || '').trim();
  if (!videoPath || !fs.existsSync(videoPath)) {
    throw util.userError('请先选择有效的源视频文件');
  }
  const bin = await requireFfmpegPath();
  const s = app.settings.all();
  const mode = String(p.mode || 'hard_ass'); // hard_ass | soft_mp4 | soft_mkv
  const conflict = String(p.conflict || s.conflict || 'suffix');
  const outDir = String(p.outputDir || '').trim() && path.isAbsolute(String(p.outputDir).trim())
    ? path.resolve(String(p.outputDir).trim())
    : effectiveOutputDir();
  fs.mkdirSync(outDir, { recursive: true });

  // Resolve subtitle cues or external subtitle file
  let cues = [];
  const externalSub = String(p.subtitlePath || '').trim();
  if (externalSub) {
    if (!fs.existsSync(externalSub)) throw util.userError(`字幕文件不存在：${externalSub}`);
    cues = subIo.parseSubtitles(fs.readFileSync(externalSub, 'utf8'), path.extname(externalSub));
  } else if (Array.isArray(p.cues) && p.cues.length) {
    cues = subIo.normalizeCues(p.cues);
  } else if (workspaceState.cues.length) {
    cues = subIo.normalizeCues(workspaceState.cues);
  }
  if (!cues.length) {
    throw util.userError('当前没有可压制的字幕，请先打轴/识别、导入字幕或选择外部字幕文件');
  }

  const style = styleFromSettingsAndPayload(p.style || p);
  const crf = Number(p.crf !== undefined ? p.crf : s.crf) || 20;
  const preset = String(p.preset || s.preset || 'veryfast');
  const stem = util.sanitizeFilename(path.basename(videoPath, path.extname(videoPath)), 'video');
  const ext = mode === 'soft_mkv' ? '.mkv' : '.mp4';
  const tag = mode === 'hard_ass' ? '硬字幕' : (mode === 'soft_mkv' ? '软字幕MKV' : '软字幕');
  const dest = resolveOutFile(outDir, `${stem}_${tag}${ext}`, conflict);
  if (dest.skip) {
    return { skipped: true, path: dest.path, dir: outDir };
  }

  const snap = app.jobs.start({
    title: `${mode === 'hard_ass' ? '烧录硬字幕' : '封装软字幕'}：${path.basename(videoPath)}`,
    kind: 'video',
    source: videoPath,
    meta: { op: 'burn', mode }
  }, async (job) => {
    const workDir = path.join(app.tmpDir(), `autosub-burn-${job.id}`);
    fs.mkdirSync(workDir, { recursive: true });

    try {
      job.update({ percent: 8, text: '探测源视频分辨率与时长…' });
      const info = await app.media.probe(videoPath, { bin, signal: job.signal });
      if (!info.hasVideo) throw util.userError('所选文件不包含视频画面，无法压制字幕');
      const duration = Number(info.duration) || 0;

      if (mode === 'hard_ass') {
        job.update({ percent: 15, text: '生成自定义样式 ASS 字幕文件…' });
        const playResX = info.width || 1920;
        const playResY = info.height || 1080;
        // Scale font size gently relative to 1080p height when burning to smaller videos
        const scaledFontSize = Math.max(14, Math.round(style.fontSize * (playResY / 1080)));
        const scaledMarginV = Math.max(8, Math.round(style.marginV * (playResY / 1080)));
        const assContent = subIo.toAss(cues, Object.assign({}, style, {
          playResX,
          playResY,
          fontSize: scaledFontSize,
          marginV: scaledMarginV
        }));
        const assPath = path.join(workDir, 'burn_style.ass');
        fs.writeFileSync(assPath, assContent, 'utf8');

        job.update({ percent: 22, text: 'FFmpeg 正在渲染硬字幕（libass）…' });
        const args = ffSub.buildHardSubBurnArgs({
          videoInput: videoPath,
          assPath,
          outputPath: dest.path,
          crf,
          preset
        });
        await app.media.ffmpeg(args, {
          bin,
          duration,
          signal: job.signal,
          onProgress: (prog) => {
            if (prog && prog.percent !== null) {
              job.update({ percent: 22 + prog.percent * 0.75 });
            }
          }
        });
      } else {
        const container = mode === 'soft_mkv' ? 'mkv' : 'mp4';
        const subFile = path.join(workDir, container === 'mkv' ? 'track.ass' : 'track.srt');
        if (container === 'mkv') {
          fs.writeFileSync(subFile, subIo.toAss(cues, style), 'utf8');
        } else {
          fs.writeFileSync(subFile, subIo.toSrt(cues), 'utf8');
        }
        job.update({ percent: 25, text: `FFmpeg 无损封装软字幕 (${container.toUpperCase()})…` });
        const args = ffSub.buildSoftSubMuxArgs({
          videoInput: videoPath,
          subInput: subFile,
          outputPath: dest.path,
          container,
          language: String(p.language || 'zho'),
          title: String(p.trackTitle || '中文/默认字幕')
        });
        await app.media.ffmpeg(args, {
          bin,
          duration,
          signal: job.signal,
          onProgress: (prog) => {
            if (prog && prog.percent !== null) {
              job.update({ percent: 25 + prog.percent * 0.72 });
            }
          }
        });
      }

      const size = fs.existsSync(dest.path) ? fs.statSync(dest.path).size : 0;
      return { path: dest.path, dir: outDir, size, mode, count: cues.length };
    } finally {
      try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    }
  });

  return { jobId: snap.id, path: dest.path, dir: outDir };
}

module.exports = createApp({
  title: '视频自动转字幕工坊',
  page: 'ui/index.html',
  width: 1140,
  height: 760,
  minWidth: 920,
  minHeight: 620,
  tools: [TOOL_NAME],
  settings: {
    outputDir: '',
    conflict: 'suffix',
    // VAD defaults
    silenceDb: -34,
    minSilenceMs: 300,
    minCueMs: 300,
    maxCueMs: 6500,
    padMs: 60,
    // Local Whisper CLI
    whisperBin: '',
    whisperModel: 'small',
    whisperLanguage: 'zh',
    // OpenAI-compatible STT API
    apiPreset: 'siliconflow',
    apiUrl: stt.API_PRESETS.siliconflow.url,
    apiKey: '',
    apiModel: stt.API_PRESETS.siliconflow.model,
    apiLanguage: 'zh',
    apiPrompt: '',
    // ASS Hard-sub style defaults
    fontName: 'Microsoft YaHei',
    fontSize: 54,
    primaryColor: '#FFFFFF',
    secondaryColor: '#FDE047',
    outlineColor: '#000000',
    backColor: '#000000',
    backOpacity: 65,
    borderStyle: 1,
    outline: 2.5,
    shadow: 1.5,
    bold: true,
    alignment: 2,
    marginV: 44,
    crf: 20,
    preset: 'veryfast'
  },
  historyMax: 600,
  setup(a) {
    app = a;

    app.handle('tools.status', () => ffmpegStatus());
    app.handle('whisper.detect', (p) => stt.detectLocalWhisper((p && p.customBin) || app.settings.get('whisperBin')));
    app.handle('autosub.apiPresets', () => stt.API_PRESETS);

    app.handle('autosub.outputDir', () => {
      const dir = effectiveOutputDir();
      fs.mkdirSync(dir, { recursive: true });
      return { outputDir: dir };
    });

    app.handle('autosub.openOutputDir', () => {
      const dir = effectiveOutputDir();
      fs.mkdirSync(dir, { recursive: true });
      return app.openDir(dir);
    });

    app.handle('autosub.probe', (p) => probeMedia(p && p.path));

    app.handle('autosub.state.get', () => ({
      mediaPath: workspaceState.mediaPath,
      mediaInfo: workspaceState.mediaInfo,
      cues: workspaceState.cues,
      lastStats: workspaceState.lastStats
    }));

    app.handle('autosub.cues.set', (p) => {
      const next = subIo.normalizeCues(p && p.cues);
      workspaceState.cues = next;
      return { cues: next, count: next.length };
    });

    app.handle('autosub.transcribe', (p) => startTranscribeJob(p));

    app.handle('autosub.align', (p) => {
      const scriptText = String((p && p.scriptText) || '').trim();
      if (!scriptText) throw util.userError('请先粘贴需要对齐的台词文本');
      const baseCues = Array.isArray(p && p.cues) && p.cues.length ? p.cues : workspaceState.cues;
      const aligned = subIo.alignScriptToSegments(scriptText, baseCues, {
        maxCharsPerLine: Number(p && p.maxCharsPerLine) || 26
      });
      workspaceState.cues = aligned;
      return { cues: aligned, count: aligned.length };
    });

    app.handle('autosub.shift', (p) => {
      const offsetMs = Number(p && p.offsetMs);
      if (!Number.isFinite(offsetMs)) throw util.userError('请输入有效的时间偏移毫秒数');
      const baseCues = Array.isArray(p && p.cues) ? p.cues : workspaceState.cues;
      const shifted = subIo.shiftCues(baseCues, offsetMs);
      workspaceState.cues = shifted;
      return { cues: shifted, count: shifted.length };
    });

    app.handle('autosub.importFile', (p) => {
      const filePath = String((p && p.path) || '').trim();
      if (!filePath || !fs.existsSync(filePath)) throw util.userError('请选择存在的字幕文件');
      const raw = fs.readFileSync(filePath, 'utf8');
      const format = subIo.detectFormat(filePath, p && p.format);
      const cues = subIo.parseSubtitles(raw, format);
      if (!cues.length) throw util.userError('未能从该文件中解析出有效字幕条目');
      workspaceState.cues = cues;
      return { path: filePath, format, cues, count: cues.length };
    });

    app.handle('autosub.exportFile', (p) => {
      const opts = p || {};
      const cues = subIo.normalizeCues(Array.isArray(opts.cues) ? opts.cues : workspaceState.cues);
      if (!cues.length) throw util.userError('当前没有可导出的字幕内容');
      const format = String(opts.format || 'srt').toLowerCase().replace(/^\./, '');
      const shifted = opts.offsetMs ? subIo.shiftCues(cues, Number(opts.offsetMs)) : cues;
      const style = styleFromSettingsAndPayload(opts.style || {});
      const content = subIo.serializeSubtitles(shifted, format, style);

      const outDir = effectiveOutputDir();
      const baseName = util.sanitizeFilename(
        opts.baseName || (workspaceState.mediaPath ? path.basename(workspaceState.mediaPath, path.extname(workspaceState.mediaPath)) : 'subtitle'),
        'subtitle'
      );
      const dest = resolveOutFile(outDir, `${baseName}.${format}`, String(app.settings.get('conflict') || 'suffix'));
      fs.writeFileSync(dest.path, content, 'utf8');
      return {
        path: dest.path,
        dir: outDir,
        format,
        size: fs.statSync(dest.path).size,
        count: shifted.length
      };
    });

    app.handle('autosub.convertFile', (p) => {
      const opts = p || {};
      let cues = [];
      let baseName = 'converted';
      if (opts.inputPath) {
        if (!fs.existsSync(opts.inputPath)) throw util.userError(`源文件不存在：${opts.inputPath}`);
        const raw = fs.readFileSync(opts.inputPath, 'utf8');
        cues = subIo.parseSubtitles(raw, path.extname(opts.inputPath));
        baseName = path.basename(opts.inputPath, path.extname(opts.inputPath));
      } else {
        cues = workspaceState.cues.slice();
        if (workspaceState.mediaPath) {
          baseName = path.basename(workspaceState.mediaPath, path.extname(workspaceState.mediaPath));
        }
      }
      if (!cues.length) throw util.userError('没有可转换的字幕条目');
      const format = String(opts.format || 'srt').toLowerCase().replace(/^\./, '');
      const offsetMs = Number(opts.offsetMs) || 0;
      const shifted = offsetMs ? subIo.shiftCues(cues, offsetMs) : cues;
      const style = styleFromSettingsAndPayload(opts.style || {});
      const content = subIo.serializeSubtitles(shifted, format, style);

      const outDir = effectiveOutputDir();
      const safeBase = util.sanitizeFilename(baseName, 'subtitle');
      const dest = resolveOutFile(outDir, `${safeBase}_转换.${format}`, String(app.settings.get('conflict') || 'suffix'));
      fs.writeFileSync(dest.path, content, 'utf8');
      return {
        path: dest.path,
        dir: outDir,
        format,
        size: fs.statSync(dest.path).size,
        count: shifted.length
      };
    });

    app.handle('autosub.mergeBilingual', (p) => {
      const opts = p || {};
      const primaryPath = String(opts.primaryPath || '').trim();
      const secondaryPath = String(opts.secondaryPath || '').trim();
      if (!primaryPath || !fs.existsSync(primaryPath)) throw util.userError('请选择有效的主字幕文件');
      if (!secondaryPath || !fs.existsSync(secondaryPath)) throw util.userError('请选择有效的副字幕文件');

      const primaryCues = subIo.parseSubtitles(fs.readFileSync(primaryPath, 'utf8'), path.extname(primaryPath));
      const secondaryCues = subIo.parseSubtitles(fs.readFileSync(secondaryPath, 'utf8'), path.extname(secondaryPath));
      if (!primaryCues.length) throw util.userError('主字幕文件为空或格式不支持');
      if (!secondaryCues.length) throw util.userError('副字幕文件为空或格式不支持');

      const merged = subIo.mergeBilingual(primaryCues, secondaryCues, {
        mode: String(opts.mode || 'time'),
        toleranceMs: Number(opts.toleranceMs !== undefined ? opts.toleranceMs : 500)
      });
      const format = String(opts.format || 'ass').toLowerCase() === 'srt' ? 'srt' : 'ass';
      const style = styleFromSettingsAndPayload(opts.style || {});
      const content = subIo.serializeSubtitles(merged, format, style);

      const outDir = effectiveOutputDir();
      const safeBase = util.sanitizeFilename(path.basename(primaryPath, path.extname(primaryPath)), 'bilingual');
      const dest = resolveOutFile(outDir, `${safeBase}_双语.${format}`, String(app.settings.get('conflict') || 'suffix'));
      fs.writeFileSync(dest.path, content, 'utf8');
      if (opts.loadIntoEditor !== false) {
        workspaceState.cues = merged;
      }
      return {
        path: dest.path,
        dir: outDir,
        format,
        size: fs.statSync(dest.path).size,
        count: merged.length,
        cues: merged
      };
    });

    app.handle('autosub.burn', (p) => startBurnJob(p));
  }
});
