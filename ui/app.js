(async () => {
  'use strict';

  const { $, h, clear } = Kit;
  await Kit.init();

  const showView = Kit.tabs(document);
  let currentCues = [];
  let apiPresets = {};
  let syncTimer = null;

  // ---------------- Format helpers ----------------

  function pad2(n) {
    return String(Math.floor(Math.max(0, n))).padStart(2, '0');
  }

  function pad3(n) {
    return String(Math.floor(Math.max(0, n))).padStart(3, '0');
  }

  function fmtTime(ms) {
    const total = Math.max(0, Math.round(Number(ms) || 0));
    const hh = Math.floor(total / 3600000);
    const mm = Math.floor((total % 3600000) / 60000);
    const ss = Math.floor((total % 60000) / 1000);
    const frac = total % 1000;
    return `${pad2(hh)}:${pad2(mm)}:${pad2(ss)},${pad3(frac)}`;
  }

  function parseTime(str) {
    const s = String(str || '').trim();
    const m = /^(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(s);
    if (!m) return NaN;
    const frac = (m[4] || '0').padEnd(3, '0').slice(0, 3);
    return ((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000) + Number(frac);
  }

  function setStatus(text) {
    const el = $('#status-line');
    if (el) el.textContent = text;
  }

  // ---------------- Tools & Whisper status ----------------

  async function refreshToolStatus() {
    const st = await Kit.invoke('tools.status');
    const badge = $('#tool-badge');
    const banner = $('#tool-banner');
    if (st && st.ready) {
      badge.className = 'kit-badge ok';
      badge.textContent = `FFmpeg ${st.version || '已就绪'}`;
      banner.classList.add('kit-hidden');
    } else {
      badge.className = 'kit-badge warn';
      badge.textContent = st && st.reason === 'VERSION_TOO_LOW' ? 'FFmpeg 需更新' : 'FFmpeg 未安装';
      banner.classList.remove('kit-hidden');
    }
    return st;
  }

  async function refreshWhisperStatus() {
    const det = await Kit.invoke('whisper.detect');
    const badge = $('#whisper-badge');
    const detail = $('#whisper-detail');
    if (det && det.available && det.preferred) {
      badge.className = 'kit-badge ok';
      badge.textContent = `本机 Whisper：${det.preferred.name}`;
      detail.textContent = `已检测到 ${det.engines.length} 个本机 CLI：${det.engines.map((e) => `${e.name} (${e.path})`).join('；')}`;
    } else {
      badge.className = 'kit-badge';
      badge.textContent = '本机未装 Whisper（可用纯本地 VAD）';
      detail.textContent = '未在系统 PATH 检测到 whisper-cli / faster-whisper / whisper。您仍可直接使用「纯本地智能打轴」或配置 OpenAI 兼容 API。';
    }
    return det;
  }

  async function refreshOutputDir() {
    const r = await Kit.invoke('autosub.outputDir');
    $('#effective-dir').textContent = (r && r.outputDir) || '';
  }

  // ---------------- Media probe ----------------

  function renderMediaMeta(meta) {
    const box = $('#media-meta');
    clear(box);
    if (!meta) {
      box.classList.add('kit-hidden');
      return;
    }
    box.classList.remove('kit-hidden');
    const items = [
      ['文件', meta.name || ''],
      ['时长', Kit.formatDuration(meta.duration)],
      ['大小', meta.size ? Kit.formatBytes(meta.size) : '-']
    ];
    if (meta.hasVideo) items.push(['视频', `${meta.width}x${meta.height} ${meta.vcodec || ''}`.trim()]);
    if (meta.hasAudio) items.push(['音频', meta.acodec || '有音轨']);
    else items.push(['音频', '无音轨']);
    if (Array.isArray(meta.subtitles) && meta.subtitles.length) {
      items.push(['内嵌字幕', `${meta.subtitles.length} 条轨道`]);
    }
    for (const [k, v] of items) {
      box.append(h('span', { class: 'as-meta-item' }, `${k}：`, h('strong', null, v)));
    }
  }

  async function probeCurrentMedia() {
    const p = ($('#media-path').value || '').trim();
    if (!p) return;
    const meta = await Kit.invoke('autosub.probe', { path: p });
    renderMediaMeta(meta);
    if (meta.hasVideo && !$('#burn-video-path').value.trim()) {
      $('#burn-video-path').value = p;
    }
    setStatus(`已读取媒体：${meta.name}（${Kit.formatDuration(meta.duration)}）`);
  }

  // ---------------- Cue editor ----------------

  function scheduleSyncCues() {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(() => {
      Kit.invoke('autosub.cues.set', { cues: currentCues }).catch(() => {});
    }, 250);
  }

  function updateEditorBadge() {
    const count = currentCues.length;
    const badge = $('#cue-count-badge');
    badge.textContent = String(count);
    badge.classList.toggle('kit-hidden', count === 0);
    const totalMs = count ? currentCues[count - 1].endMs : 0;
    $('#editor-summary').textContent = `共 ${count} 条字幕 · 总跨度 ${Kit.formatDuration(totalMs / 1000)}`;
  }

  function renderCues() {
    const tbody = $('#cue-tbody');
    clear(tbody);
    const hasCues = currentCues.length > 0;
    $('#editor-empty').classList.toggle('kit-hidden', hasCues);
    $('#editor-table-wrap').classList.toggle('kit-hidden', !hasCues);
    updateEditorBadge();
    if (!hasCues) return;

    currentCues.forEach((cue, idx) => {
      const startInput = h('input', {
        class: 'kit-input as-time-input',
        value: fmtTime(cue.startMs),
        onChange: () => {
          const parsed = parseTime(startInput.value);
          if (Number.isFinite(parsed)) {
            cue.startMs = parsed;
            if (cue.endMs <= cue.startMs) cue.endMs = cue.startMs + 500;
            cue.durationMs = cue.endMs - cue.startMs;
            durCell.textContent = `${((cue.endMs - cue.startMs) / 1000).toFixed(2)}s`;
            scheduleSyncCues();
          } else {
            startInput.value = fmtTime(cue.startMs);
          }
        }
      });

      const endInput = h('input', {
        class: 'kit-input as-time-input',
        value: fmtTime(cue.endMs),
        onChange: () => {
          const parsed = parseTime(endInput.value);
          if (Number.isFinite(parsed) && parsed > cue.startMs) {
            cue.endMs = parsed;
            cue.durationMs = cue.endMs - cue.startMs;
            durCell.textContent = `${((cue.endMs - cue.startMs) / 1000).toFixed(2)}s`;
            scheduleSyncCues();
          } else {
            endInput.value = fmtTime(cue.endMs);
          }
        }
      });

      const durCell = h('td', { class: 'kit-mono kit-muted' }, `${((cue.endMs - cue.startMs) / 1000).toFixed(2)}s`);

      const textInput = h('input', {
        class: 'kit-input as-cue-input',
        value: cue.text || '',
        placeholder: '输入字幕文本…',
        onInput: () => {
          cue.text = textInput.value;
          scheduleSyncCues();
        }
      });

      const secInput = h('input', {
        class: 'kit-input as-cue-input',
        value: cue.secondaryText || '',
        placeholder: '可选双语译文…',
        onInput: () => {
          cue.secondaryText = secInput.value;
          scheduleSyncCues();
        }
      });

      const actions = h('div', { class: 'as-cue-actions' },
        h('button', {
          class: 'kit-btn sm ghost',
          title: '在下方插入一条',
          onClick: () => {
            const nextStart = cue.endMs + 100;
            currentCues.splice(idx + 1, 0, {
              id: `cue_${Date.now()}_${idx}`,
              startMs: nextStart,
              endMs: nextStart + 1500,
              durationMs: 1500,
              text: ''
            });
            renderCues();
            scheduleSyncCues();
          }
        }, '+'),
        h('button', {
          class: 'kit-btn sm ghost danger',
          title: '删除此条',
          onClick: () => {
            currentCues.splice(idx, 1);
            renderCues();
            scheduleSyncCues();
          }
        }, '删除')
      );

      tbody.append(h('tr', null,
        h('td', { class: 'kit-muted kit-mono' }, String(idx + 1)),
        h('td', null, startInput),
        h('td', null, endInput),
        durCell,
        h('td', null, textInput),
        h('td', null, secInput),
        h('td', null, actions)
      ));
    });
  }

  // ---------------- Hard-sub style preview ----------------

  function updateStylePreview() {
    const mode = $('#burn-mode').value;
    $('#hardsub-style-box').classList.toggle('kit-hidden', mode !== 'hard_ass');
    $('#burn-sub-file-row').classList.toggle('kit-hidden', $('#burn-sub-source').value !== 'file');

    const stage = $('#style-preview-stage');
    const box = $('#style-preview-text');
    const mainEl = $('#style-preview-main');
    const secEl = $('#style-preview-sec');

    const font = $('#style-font').value || 'Microsoft YaHei';
    const fontSize = Number($('#style-fontsize').value) || 54;
    const borderStyle = Number($('#style-borderstyle').value) === 3 ? 3 : 1;
    const align = Number($('#style-alignment').value) || 2;
    const primary = $('#style-primary-color').value || '#ffffff';
    const outlineColor = $('#style-outline-color').value || '#000000';
    const backOpacity = Math.max(0, Math.min(100, Number($('#style-back-opacity').value) || 65));
    const outlineW = Math.max(0, Number($('#style-outline').value) || 2);

    stage.classList.toggle('align-top', align === 8);
    stage.classList.toggle('align-mid', align === 5);

    const previewPx = Math.max(13, Math.min(28, Math.round(fontSize * 0.37)));
    mainEl.style.fontFamily = font;
    mainEl.style.fontSize = `${previewPx}px`;
    mainEl.style.color = primary;
    secEl.style.fontFamily = font;
    secEl.style.fontSize = `${Math.max(11, Math.round(previewPx * 0.78))}px`;

    if (borderStyle === 3) {
      box.style.background = `rgba(0, 0, 0, ${(backOpacity / 100).toFixed(2)})`;
      mainEl.style.textShadow = 'none';
      secEl.style.textShadow = 'none';
    } else {
      box.style.background = 'transparent';
      const sw = Math.max(1, Math.round(outlineW));
      const shadowCss = `0 0 ${sw + 2}px ${outlineColor}, ${sw}px ${sw}px 0 ${outlineColor}, -${sw}px -${sw}px 0 ${outlineColor}, ${sw}px -${sw}px 0 ${outlineColor}, -${sw}px ${sw}px 0 ${outlineColor}`;
      mainEl.style.textShadow = shadowCss;
      secEl.style.textShadow = shadowCss;
    }

    const planText = mode === 'hard_ass'
      ? '将生成标准 ASS 字幕并用 FFmpeg libass 烧录硬字幕（自动转义 Windows 路径）。'
      : mode === 'soft_mkv'
        ? '将使用 -c copy 无损封装 MKV 内挂软字幕，无需重新编码视频。'
        : '将使用 -c copy -c:s mov_text 无损封装 MP4 软字幕，播放器可自由开关。';
    $('#burn-plan-text').textContent = planText;
  }

  function syncEngineHint() {
    const v = $('#stt-engine').value;
    const hint = $('#engine-hint');
    if (v === 'local_whisper') {
      hint.textContent = '调用本机已安装的 whisper-cli / faster-whisper / whisper 离线识别并生成完整文字与时间轴。';
    } else if (v === 'openai_api') {
      hint.textContent = '先用纯本地 VAD 精准切分语音段，再分段发送至您在「设置」页填写的 OpenAI 兼容 API 识别填词。';
    } else {
      hint.textContent = '纯本地离线执行：提取 16kHz 单声道 PCM WAV，用能量 + 过零率 VAD 算法精准切分语音时间轴，无需下载大模型。';
    }
  }

  // ---------------- Event wiring ----------------

  $('#btn-open-output').addEventListener('click', () => Kit.busy($('#btn-open-output'), () => Kit.invoke('autosub.openOutputDir')));
  $('#btn-install-ffmpeg-banner').addEventListener('click', () => {
    Kit.toolPrompt('ffmpeg').then(() => refreshToolStatus()).catch(() => {});
  });
  $('#tool-recheck').addEventListener('click', () => Kit.busy($('#tool-recheck'), async () => {
    await refreshToolStatus();
    await toolsCtrl.refresh();
  }));

  $('#btn-pick-media').addEventListener('click', () => Kit.busy($('#btn-pick-media'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择视频或音频文件',
      multi: false,
      filters: [{ name: '音视频文件', extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'flv', 'mp3', 'wav', 'm4a', 'flac', 'aac', 'ogg'] }]
    });
    if (!picked || !picked[0]) return;
    $('#media-path').value = picked[0];
    if (!$('#burn-video-path').value.trim()) $('#burn-video-path').value = picked[0];
    await probeCurrentMedia().catch((err) => {
      if (err && err.code === 'TOOL_MISSING') Kit.handleError(err);
      else Kit.toast(err.message || String(err), 'warn');
    });
  }));

  $('#btn-probe-media').addEventListener('click', () => Kit.busy($('#btn-probe-media'), () => probeCurrentMedia()));

  $('#vad-silence-db').addEventListener('input', () => {
    $('#lbl-silence-db').textContent = String($('#vad-silence-db').value);
  });

  $('#stt-engine').addEventListener('change', syncEngineHint);

  $('#btn-start-transcribe').addEventListener('click', () => Kit.busy($('#btn-start-transcribe'), async () => {
    const mediaPath = ($('#media-path').value || '').trim();
    if (!mediaPath) {
      Kit.toast('请先选择视频或音频文件', 'warn');
      return;
    }
    const res = await Kit.invoke('autosub.transcribe', {
      mediaPath,
      engine: $('#stt-engine').value,
      silenceDb: Number($('#vad-silence-db').value),
      minSilenceMs: Number($('#vad-min-silence').value),
      minCueMs: Number($('#vad-min-cue').value),
      maxCueMs: Number($('#vad-max-cue').value),
      scriptText: ($('#script-input').value || '').trim(),
      maxCharsPerLine: Number($('#align-max-chars').value) || 26
    });
    Kit.toast('已创建打轴 / 识别任务，完成后将自动载入时间轴编辑器', 'ok');
    setStatus(`正在处理任务 ${res.jobId}…`);
    showView('jobs');
  }));

  $('#btn-align-script').addEventListener('click', () => Kit.busy($('#btn-align-script'), async () => {
    const scriptText = ($('#script-input').value || '').trim();
    if (!scriptText) {
      Kit.toast('请先粘贴需要对齐的台词文本', 'warn');
      return;
    }
    const res = await Kit.invoke('autosub.align', {
      scriptText,
      cues: currentCues,
      maxCharsPerLine: Number($('#align-max-chars').value) || 26
    });
    currentCues = res.cues || [];
    renderCues();
    Kit.toast(`已对齐生成 ${res.count} 条带时间戳的字幕`, 'ok');
    showView('editor');
  }));

  // Editor actions
  $('#btn-import-sub').addEventListener('click', () => Kit.busy($('#btn-import-sub'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '导入字幕文件',
      multi: false,
      filters: [{ name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt', 'lrc', 'txt'] }]
    });
    if (!picked || !picked[0]) return;
    const res = await Kit.invoke('autosub.importFile', { path: picked[0] });
    currentCues = res.cues || [];
    renderCues();
    Kit.toast(`已导入 ${res.count} 条字幕 (${res.format.toUpperCase()})`, 'ok');
  }));

  $('#btn-export-sub').addEventListener('click', () => Kit.busy($('#btn-export-sub'), async () => {
    const fmt = $('#editor-export-format').value;
    const res = await Kit.invoke('autosub.exportFile', { cues: currentCues, format: fmt });
    Kit.toast(`已导出 ${res.format.toUpperCase()}（${res.count} 条）：${res.path}`, 'ok', 3500);
    setStatus(`已导出字幕：${res.path}`);
  }));

  $('#btn-add-cue').addEventListener('click', () => {
    const lastEnd = currentCues.length ? currentCues[currentCues.length - 1].endMs : 0;
    const startMs = lastEnd ? lastEnd + 200 : 0;
    currentCues.push({
      id: `cue_${Date.now()}`,
      startMs,
      endMs: startMs + 2000,
      durationMs: 2000,
      text: ''
    });
    renderCues();
    scheduleSyncCues();
  });

  $('#btn-apply-shift').addEventListener('click', () => Kit.busy($('#btn-apply-shift'), async () => {
    const offsetMs = Number($('#shift-ms-input').value);
    if (!Number.isFinite(offsetMs) || offsetMs === 0) {
      Kit.toast('请输入非零的时间偏移毫秒数', 'warn');
      return;
    }
    const res = await Kit.invoke('autosub.shift', { cues: currentCues, offsetMs });
    currentCues = res.cues || [];
    renderCues();
    Kit.toast(`已将 ${res.count} 条字幕整体偏移 ${offsetMs > 0 ? '+' : ''}${offsetMs} ms`, 'ok');
  }));

  $('#btn-replace-all').addEventListener('click', () => {
    const find = $('#find-text').value;
    const rep = $('#replace-text').value;
    if (!find) {
      Kit.toast('请输入要查找的文本', 'warn');
      return;
    }
    let hits = 0;
    for (const c of currentCues) {
      if (c.text && c.text.includes(find)) {
        c.text = c.text.split(find).join(rep);
        hits++;
      }
      if (c.secondaryText && c.secondaryText.includes(find)) {
        c.secondaryText = c.secondaryText.split(find).join(rep);
        hits++;
      }
    }
    renderCues();
    scheduleSyncCues();
    Kit.toast(hits ? `已替换 ${hits} 处字幕文本` : '未找到匹配内容', hits ? 'ok' : '');
  });

  $('#btn-clear-cues').addEventListener('click', async () => {
    if (!currentCues.length) return;
    if (!(await Kit.confirm({ message: '清空编辑器中的全部字幕条目？', danger: true, okText: '清空' }))) return;
    currentCues = [];
    renderCues();
    await Kit.invoke('autosub.cues.set', { cues: [] });
  });

  // Burn & Convert actions
  $('#btn-pick-burn-video').addEventListener('click', () => Kit.busy($('#btn-pick-burn-video'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择源视频',
      multi: false,
      filters: [{ name: '视频文件', extensions: ['mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v', 'flv'] }]
    });
    if (picked && picked[0]) $('#burn-video-path').value = picked[0];
  }));

  $('#btn-pick-burn-sub').addEventListener('click', () => Kit.busy($('#btn-pick-burn-sub'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择外部字幕文件',
      multi: false,
      filters: [{ name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt'] }]
    });
    if (picked && picked[0]) $('#burn-sub-path').value = picked[0];
  }));

  $('#btn-start-burn').addEventListener('click', () => Kit.busy($('#btn-start-burn'), async () => {
    const videoPath = ($('#burn-video-path').value || $('#media-path').value || '').trim();
    if (!videoPath) {
      Kit.toast('请先选择源视频文件', 'warn');
      return;
    }
    const useExternal = $('#burn-sub-source').value === 'file';
    const res = await Kit.invoke('autosub.burn', {
      videoPath,
      mode: $('#burn-mode').value,
      subtitlePath: useExternal ? ($('#burn-sub-path').value || '').trim() : '',
      cues: useExternal ? undefined : currentCues
    });
    if (res && res.skipped) {
      Kit.toast(`输出文件已存在，已按设置跳过：${res.path}`, 'warn');
      return;
    }
    Kit.toast('已启动字幕压制 / 封装任务', 'ok');
    showView('jobs');
  }));

  $('#btn-pick-conv-in').addEventListener('click', () => Kit.busy($('#btn-pick-conv-in'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择待转换字幕文件',
      multi: false,
      filters: [{ name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt', 'lrc', 'txt'] }]
    });
    if (picked && picked[0]) $('#conv-input-path').value = picked[0];
  }));

  $('#btn-run-convert').addEventListener('click', () => Kit.busy($('#btn-run-convert'), async () => {
    const res = await Kit.invoke('autosub.convertFile', {
      inputPath: ($('#conv-input-path').value || '').trim() || undefined,
      format: $('#conv-format').value,
      offsetMs: Number($('#conv-offset-ms').value) || 0
    });
    Kit.toast(`转换完成（${res.count} 条）：${res.path}`, 'ok', 3500);
    setStatus(`已导出转换字幕：${res.path}`);
  }));

  $('#btn-pick-bi-primary').addEventListener('click', () => Kit.busy($('#btn-pick-bi-primary'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择主字幕文件',
      multi: false,
      filters: [{ name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt'] }]
    });
    if (picked && picked[0]) $('#bi-primary-path').value = picked[0];
  }));

  $('#btn-pick-bi-secondary').addEventListener('click', () => Kit.busy($('#btn-pick-bi-secondary'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择副字幕文件',
      multi: false,
      filters: [{ name: '字幕文件', extensions: ['srt', 'ass', 'ssa', 'vtt'] }]
    });
    if (picked && picked[0]) $('#bi-secondary-path').value = picked[0];
  }));

  $('#btn-run-bilingual').addEventListener('click', () => Kit.busy($('#btn-run-bilingual'), async () => {
    const res = await Kit.invoke('autosub.mergeBilingual', {
      primaryPath: ($('#bi-primary-path').value || '').trim(),
      secondaryPath: ($('#bi-secondary-path').value || '').trim(),
      mode: $('#bi-mode').value,
      format: $('#bi-format').value,
      loadIntoEditor: true
    });
    currentCues = res.cues || [];
    renderCues();
    Kit.toast(`双语合并完成（${res.count} 条）：${res.path}`, 'ok', 3500);
    showView('editor');
  }));

  // Settings actions
  $('#btn-reset-dir').addEventListener('click', () => Kit.busy($('#btn-reset-dir'), async () => {
    await Kit.invoke('kit:settings.set', { outputDir: '' });
    await refreshOutputDir();
  }));

  $('#btn-detect-whisper').addEventListener('click', () => Kit.busy($('#btn-detect-whisper'), () => refreshWhisperStatus()));

  $('#btn-pick-whisper-bin').addEventListener('click', () => Kit.busy($('#btn-pick-whisper-bin'), async () => {
    const picked = await Kit.invoke('kit:pick.files', {
      title: '选择本机 Whisper 可执行文件',
      multi: false,
      filters: [{ name: '可执行文件', extensions: ['exe', 'cmd', 'bat', '*'] }]
    });
    if (!picked || !picked[0]) return;
    await Kit.invoke('kit:settings.set', { whisperBin: picked[0] });
    await refreshWhisperStatus();
  }));

  $('#api-preset-select').addEventListener('change', async () => {
    const preset = apiPresets[$('#api-preset-select').value];
    if (!preset) return;
    await Kit.invoke('kit:settings.set', {
      apiPreset: preset.id,
      apiUrl: preset.url,
      apiModel: preset.model
    }).catch(Kit.handleError);
  });

  for (const sel of ['#burn-mode', '#burn-sub-source', '#style-font', '#style-fontsize', '#style-borderstyle', '#style-alignment', '#style-primary-color', '#style-outline-color', '#style-back-opacity', '#style-marginv', '#style-outline']) {
    const el = $(sel);
    if (el) {
      el.addEventListener('change', updateStylePreview);
      el.addEventListener('input', updateStylePreview);
    }
  }

  // ---------------- Mount Kit widgets ----------------

  const jobsCtrl = await Kit.mountJobs($('#jobs'), {
    emptyTitle: '还没有处理任务',
    emptyText: '开始语音打轴、识别或字幕压制后，实时进度会显示在这里。',
    onChange({ active }) {
      const badge = $('#task-count');
      badge.textContent = String(active);
      badge.classList.toggle('kit-hidden', active === 0);
    }
  });
  $('#btn-clear-jobs').addEventListener('click', () => jobsCtrl.clearFinished());
  await Kit.mountHistory($('#history'));

  await Kit.bindSettings(document, () => {
    $('#lbl-silence-db').textContent = String($('#vad-silence-db').value || -34);
    refreshOutputDir().catch(() => {});
    updateStylePreview();
  });

  const toolsCtrl = await Kit.mountTools($('#tool-card'));
  Kit.on('tools', () => refreshToolStatus().catch(() => {}));

  Kit.on('cues-ready', (data) => {
    if (!data || !Array.isArray(data.cues)) return;
    currentCues = data.cues;
    renderCues();
    if (data.mediaPath && !$('#burn-video-path').value.trim()) {
      $('#burn-video-path').value = data.mediaPath;
    }
    setStatus(`识别完成：共 ${currentCues.length} 条字幕${data.srtPath ? `（已保存 ${data.srtPath}）` : ''}`);
  });

  // ---------------- Initial state load ----------------

  apiPresets = await Kit.invoke('autosub.apiPresets').catch(() => ({}));
  const initState = await Kit.invoke('autosub.state.get').catch(() => null);
  if (initState) {
    if (initState.mediaPath) {
      $('#media-path').value = initState.mediaPath;
      $('#burn-video-path').value = initState.mediaPath;
    }
    if (initState.mediaInfo) renderMediaMeta(initState.mediaInfo);
    if (Array.isArray(initState.cues)) currentCues = initState.cues;
  }

  $('#lbl-silence-db').textContent = String($('#vad-silence-db').value || -34);
  syncEngineHint();
  renderCues();
  updateStylePreview();

  await Promise.all([
    refreshToolStatus().catch(() => {}),
    refreshWhisperStatus().catch(() => {}),
    refreshOutputDir().catch(() => {})
  ]);

  window.__appReady = true;
})();
