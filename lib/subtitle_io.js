'use strict';

/**
 * Subtitle I/O & processing utilities:
 * - Parse & serialize SRT, ASS, VTT, LRC, TXT
 * - Batch time-offset shift (+/- ms)
 * - Bilingual merge (2 subtitle tracks -> 1 bilingual ASS / SRT)
 * - Script-to-VAD proportional alignment (Chinese & English punctuation-aware)
 */

const path = require('path');

function pad2(n) {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0');
}

function pad3(n) {
  return String(Math.floor(Math.max(0, n))).padStart(3, '0');
}

function formatSrtTime(ms) {
  const total = Math.max(0, Math.round(Number(ms) || 0));
  const h = Math.floor(total / 3600000);
  const m = Math.floor((total % 3600000) / 60000);
  const s = Math.floor((total % 60000) / 1000);
  const frac = total % 1000;
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(frac)}`;
}

function formatVttTime(ms) {
  return formatSrtTime(ms).replace(',', '.');
}

function formatAssTime(ms) {
  // Round to centiseconds first to prevent .100 overflow
  const csTotal = Math.max(0, Math.round((Number(ms) || 0) / 10));
  const h = Math.floor(csTotal / 360000);
  const m = Math.floor((csTotal % 360000) / 6000);
  const s = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `${h}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
}

function formatLrcTime(ms) {
  const csTotal = Math.max(0, Math.round((Number(ms) || 0) / 10));
  const m = Math.floor(csTotal / 6000);
  const s = Math.floor((csTotal % 6000) / 100);
  const cs = csTotal % 100;
  return `[${pad2(m)}:${pad2(s)}.${pad2(cs)}]`;
}

function parseTimestamp(str) {
  const raw = String(str || '').trim().replace(/^\[|\]$/g, '');
  if (!raw) return NaN;

  // HH:MM:SS,mmm or HH:MM:SS.mmm or H:MM:SS.cc
  let m = /^(\d{1,2}):(\d{2}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(raw);
  if (m) {
    const h = Number(m[1]);
    const min = Number(m[2]);
    const sec = Number(m[3]);
    const fracStr = m[4] || '0';
    const fracMs = fracStr.length === 1 ? Number(fracStr) * 100
      : fracStr.length === 2 ? Number(fracStr) * 10
        : Number(fracStr.slice(0, 3));
    return ((h * 3600 + min * 60 + sec) * 1000) + fracMs;
  }

  // MM:SS.mmm or MM:SS.cc (VTT short form / LRC)
  m = /^(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?$/.exec(raw);
  if (m) {
    const min = Number(m[1]);
    const sec = Number(m[2]);
    const fracStr = m[3] || '0';
    const fracMs = fracStr.length === 1 ? Number(fracStr) * 100
      : fracStr.length === 2 ? Number(fracStr) * 10
        : Number(fracStr.slice(0, 3));
    return ((min * 60 + sec) * 1000) + fracMs;
  }

  return NaN;
}

function normalizeCues(cues) {
  const out = [];
  for (let i = 0; i < (Array.isArray(cues) ? cues.length : 0); i++) {
    const c = cues[i];
    if (!c) continue;
    const startMs = Math.max(0, Math.round(Number(c.startMs) || 0));
    const endMs = Math.max(startMs + 50, Math.round(Number(c.endMs) || (startMs + 1000)));
    const text = String(c.text === undefined || c.text === null ? '' : c.text).replace(/\r\n/g, '\n').trim();
    const secondaryText = c.secondaryText !== undefined && c.secondaryText !== null
      ? String(c.secondaryText).replace(/\r\n/g, '\n').trim()
      : '';
    const item = {
      id: c.id || `cue_${i + 1}`,
      index: i + 1,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      text
    };
    if (secondaryText) item.secondaryText = secondaryText;
    out.push(item);
  }
  out.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  out.forEach((c, idx) => {
    c.index = idx + 1;
    if (!c.id) c.id = `cue_${idx + 1}`;
  });
  return out;
}

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function parseSrt(content) {
  const blocks = stripBom(content).trim().split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n').map((l) => l.trimEnd());
    let timeIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (lines[i].includes('-->')) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx < 0) continue;
    const m = /^([^\s]+)\s*-->\s*([^\s]+)/.exec(lines[timeIdx].trim());
    if (!m) continue;
    const startMs = parseTimestamp(m[1]);
    const endMs = parseTimestamp(m[2]);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const textLines = lines.slice(timeIdx + 1).filter((l, idx, arr) => idx < arr.length - 1 || l.trim() !== '');
    const text = textLines.join('\n').trim();
    cues.push({ startMs, endMs: Math.max(startMs + 50, endMs), text });
  }
  return normalizeCues(cues);
}

function parseVtt(content) {
  const cleaned = stripBom(content)
    .replace(/^WEBVTT[^\n]*\n?/i, '')
    .replace(/^NOTE[\s\S]*?(?=\n{2,}|$)/gm, '')
    .replace(/^STYLE[\s\S]*?(?=\n{2,}|$)/gm, '');
  const blocks = cleaned.trim().split(/\n{2,}/);
  const cues = [];
  for (const block of blocks) {
    const lines = block.split('\n');
    let timeIdx = -1;
    for (let i = 0; i < Math.min(lines.length, 3); i++) {
      if (lines[i].includes('-->')) {
        timeIdx = i;
        break;
      }
    }
    if (timeIdx < 0) continue;
    const m = /^([^\s]+)\s*-->\s*([^\s]+)/.exec(lines[timeIdx].trim());
    if (!m) continue;
    const startMs = parseTimestamp(m[1]);
    const endMs = parseTimestamp(m[2]);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    const text = lines.slice(timeIdx + 1).join('\n').replace(/<\/?[^>]+>/g, '').trim();
    cues.push({ startMs, endMs: Math.max(startMs + 50, endMs), text });
  }
  return normalizeCues(cues);
}

function parseAss(content) {
  const lines = stripBom(content).split('\n');
  let inEvents = false;
  let formatCols = ['Layer', 'Start', 'End', 'Style', 'Name', 'MarginL', 'MarginR', 'MarginV', 'Effect', 'Text'];
  const cues = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith(';')) continue;
    if (/^\[(.+)\]$/.test(line)) {
      inEvents = /^\[events\]$/i.test(line);
      continue;
    }
    if (!inEvents) continue;
    if (/^Format:/i.test(line)) {
      formatCols = line.slice(7).split(',').map((s) => s.trim());
      continue;
    }
    if (!/^Dialogue:/i.test(line)) continue;
    const body = line.slice(9).trim();
    const parts = [];
    let rest = body;
    for (let i = 0; i < formatCols.length - 1; i++) {
      const idx = rest.indexOf(',');
      if (idx < 0) break;
      parts.push(rest.slice(0, idx).trim());
      rest = rest.slice(idx + 1);
    }
    parts.push(rest);

    const startIdx = formatCols.findIndex((c) => /^start$/i.test(c));
    const endIdx = formatCols.findIndex((c) => /^end$/i.test(c));
    const textIdx = formatCols.findIndex((c) => /^text$/i.test(c));
    if (startIdx < 0 || endIdx < 0 || textIdx < 0) continue;

    const startMs = parseTimestamp(parts[startIdx]);
    const endMs = parseTimestamp(parts[endIdx]);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;

    const rawText = String(parts[textIdx] || '')
      .replace(/\\N|\\n/g, '\n')
      .replace(/\\h/g, ' ')
      .replace(/\{[^}]*\}/g, '')
      .trim();

    const textLines = rawText.split('\n');
    const cue = {
      startMs,
      endMs: Math.max(startMs + 50, endMs),
      text: textLines[0] || ''
    };
    if (textLines.length > 1) {
      cue.secondaryText = textLines.slice(1).join('\n').trim();
    }
    cues.push(cue);
  }
  return normalizeCues(cues);
}

function parseLrc(content) {
  const lines = stripBom(content).split('\n');
  const rawItems = [];
  const tagRe = /\[(\d{1,3}:\d{2}(?:[.,]\d{1,3})?)\]/g;

  for (const line of lines) {
    const times = [];
    let match;
    tagRe.lastIndex = 0;
    while ((match = tagRe.exec(line)) !== null) {
      const ms = parseTimestamp(match[1]);
      if (Number.isFinite(ms)) times.push(ms);
    }
    if (!times.length) continue;
    const text = line.replace(tagRe, '').trim();
    if (!text) continue;
    for (const startMs of times) {
      rawItems.push({ startMs, text });
    }
  }

  rawItems.sort((a, b) => a.startMs - b.startMs);
  const cues = rawItems.map((item, idx) => {
    const nextStart = idx + 1 < rawItems.length ? rawItems[idx + 1].startMs : item.startMs + 3000;
    const endMs = Math.max(item.startMs + 500, Math.min(item.startMs + 6000, nextStart));
    return { startMs: item.startMs, endMs, text: item.text };
  });
  return normalizeCues(cues);
}

function parseTxt(content, defaultCueMs) {
  const dur = Math.max(500, Number(defaultCueMs) || 3000);
  const lines = stripBom(content)
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  return normalizeCues(lines.map((text, idx) => ({
    startMs: idx * dur,
    endMs: (idx + 1) * dur,
    text
  })));
}

function detectFormat(filenameOrContent, hint) {
  const h = String(hint || '').toLowerCase().replace(/^\./, '');
  if (['srt', 'ass', 'ssa', 'vtt', 'lrc', 'txt'].includes(h)) {
    return h === 'ssa' ? 'ass' : h;
  }
  const s = String(filenameOrContent || '');
  const ext = path.extname(s).toLowerCase().replace(/^\./, '');
  if (['srt', 'ass', 'ssa', 'vtt', 'lrc', 'txt'].includes(ext)) {
    return ext === 'ssa' ? 'ass' : ext;
  }
  const trimmed = stripBom(s).trim();
  if (/^WEBVTT/i.test(trimmed)) return 'vtt';
  if (/^\[Script Info\]/i.test(trimmed) || /^Dialogue:/m.test(trimmed)) return 'ass';
  if (/\d{1,2}:\d{2}:\d{2},\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2},\d{3}/.test(trimmed)) return 'srt';
  if (/\d{1,2}:\d{2}:\d{2}\.\d{3}\s*-->/.test(trimmed)) return 'vtt';
  if (/^\[\d{1,3}:\d{2}[.,]\d{2,3}\]/m.test(trimmed)) return 'lrc';
  return 'txt';
}

function parseSubtitles(content, formatHint) {
  const fmt = detectFormat(content, formatHint);
  if (fmt === 'srt') return parseSrt(content);
  if (fmt === 'vtt') return parseVtt(content);
  if (fmt === 'ass') return parseAss(content);
  if (fmt === 'lrc') return parseLrc(content);
  return parseTxt(content);
}

/**
 * Convert #RRGGBB hex color + opacity (0..100, 100 = fully opaque) to ASS &HAABBGGRR color.
 * Note: In ASS, alpha 00 = fully opaque and FF = fully transparent.
 */
function hexToAssColor(hex, opacityPct) {
  const raw = String(hex || '#FFFFFF').trim().replace(/^#/, '');
  const full = raw.length === 3
    ? raw.split('').map((c) => c + c).join('')
    : (/^[0-9a-f]{6}$/i.test(raw) ? raw : 'FFFFFF');
  const r = full.slice(0, 2).toUpperCase();
  const g = full.slice(2, 4).toUpperCase();
  const b = full.slice(4, 6).toUpperCase();
  const op = opacityPct === undefined || opacityPct === null ? 100 : Math.max(0, Math.min(100, Number(opacityPct)));
  const alphaByte = Math.round(((100 - op) / 100) * 255);
  const aa = alphaByte.toString(16).padStart(2, '0').toUpperCase();
  return `&H${aa}${b}${g}${r}`;
}

function toSrt(cues) {
  const list = normalizeCues(cues);
  return list.map((c, idx) => {
    const body = c.secondaryText ? `${c.text}\n${c.secondaryText}` : c.text;
    return `${idx + 1}\n${formatSrtTime(c.startMs)} --> ${formatSrtTime(c.endMs)}\n${body}`;
  }).join('\n\n') + (list.length ? '\n' : '');
}

function toVtt(cues) {
  const list = normalizeCues(cues);
  const body = list.map((c) => {
    const text = c.secondaryText ? `${c.text}\n${c.secondaryText}` : c.text;
    return `${formatVttTime(c.startMs)} --> ${formatVttTime(c.endMs)}\n${text}`;
  }).join('\n\n');
  return `WEBVTT\n\n${body}${list.length ? '\n' : ''}`;
}

function toLrc(cues) {
  const list = normalizeCues(cues);
  return list.map((c) => {
    const merged = c.secondaryText ? `${c.text} / ${c.secondaryText}` : c.text;
    const singleLine = merged.replace(/\s*\n\s*/g, ' ').trim();
    return `${formatLrcTime(c.startMs)}${singleLine}`;
  }).join('\n') + (list.length ? '\n' : '');
}

function toTxt(cues) {
  const list = normalizeCues(cues);
  return list.map((c) => (c.secondaryText ? `${c.text}\n${c.secondaryText}` : c.text))
    .filter(Boolean)
    .join('\n') + (list.length ? '\n' : '');
}

function escapeAssText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\{/g, '(')
    .replace(/\}/g, ')')
    .replace(/\n/g, '\\N');
}

function toAss(cues, styleOpts) {
  const list = normalizeCues(cues);
  const s = Object.assign({
    title: '视频自动转字幕工坊',
    playResX: 1920,
    playResY: 1080,
    fontName: 'Microsoft YaHei',
    fontSize: 54,
    primaryColor: '#FFFFFF',
    secondaryColor: '#FDE047',
    outlineColor: '#000000',
    backColor: '#000000',
    backOpacity: 65,
    borderStyle: 1, // 1 = outline + shadow, 3 = opaque background box
    outline: 2.5,
    shadow: 1.5,
    bold: true,
    alignment: 2, // 2 = bottom center, 5 = middle center, 8 = top center
    marginL: 48,
    marginR: 48,
    marginV: 44
  }, styleOpts || {});

  const playResX = Math.max(320, Math.round(Number(s.playResX) || 1920));
  const playResY = Math.max(240, Math.round(Number(s.playResY) || 1080));
  const fontSize = Math.max(12, Math.round(Number(s.fontSize) || 54));
  const secFontSize = Math.max(10, Math.round(fontSize * 0.8));
  const borderStyle = Number(s.borderStyle) === 3 ? 3 : 1;
  const outline = Math.max(0, Number(s.outline !== undefined ? s.outline : 2.5));
  const shadow = borderStyle === 3 ? 0 : Math.max(0, Number(s.shadow !== undefined ? s.shadow : 1.5));
  const bold = s.bold ? -1 : 0;
  const alignment = [1, 2, 3, 4, 5, 6, 7, 8, 9].includes(Number(s.alignment)) ? Number(s.alignment) : 2;
  const marginL = Math.max(0, Math.round(Number(s.marginL) || 48));
  const marginR = Math.max(0, Math.round(Number(s.marginR) || 48));
  const marginV = Math.max(0, Math.round(Number(s.marginV) || 44));

  const primaryAss = hexToAssColor(s.primaryColor, 100);
  const secondaryAss = hexToAssColor(s.secondaryColor, 100);
  const outlineAss = borderStyle === 3
    ? hexToAssColor(s.backColor, s.backOpacity)
    : hexToAssColor(s.outlineColor, 100);
  const backAss = hexToAssColor(s.backColor, s.backOpacity);
  const safeFont = String(s.fontName || 'Microsoft YaHei').replace(/[,;\r\n]/g, '');

  const lines = [
    '[Script Info]',
    `Title: ${String(s.title || 'AutoSub').replace(/[\r\n]/g, ' ')}`,
    'ScriptType: v4.00+',
    'WrapStyle: 0',
    'ScaledBorderAndShadow: yes',
    'YCbCr Matrix: TV.709',
    `PlayResX: ${playResX}`,
    `PlayResY: ${playResY}`,
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${safeFont},${fontSize},${primaryAss},${secondaryAss},${outlineAss},${backAss},${bold},0,0,0,100,100,0,0,${borderStyle},${outline},${shadow},${alignment},${marginL},${marginR},${marginV},1`,
    `Style: Secondary,${safeFont},${secFontSize},${secondaryAss},${primaryAss},${outlineAss},${backAss},0,0,0,0,100,100,0,0,${borderStyle},${Math.max(1, outline * 0.85)},${shadow},${alignment},${marginL},${marginR},${marginV},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text'
  ];

  for (const cue of list) {
    const start = formatAssTime(cue.startMs);
    const end = formatAssTime(cue.endMs);
    const primary = escapeAssText(cue.text);
    const text = cue.secondaryText
      ? `${primary}\\N{\\rSecondary}${escapeAssText(cue.secondaryText)}`
      : primary;
    lines.push(`Dialogue: 0,${start},${end},Default,,0,0,0,,${text}`);
  }

  return lines.join('\n') + '\n';
}

function serializeSubtitles(cues, format, styleOpts) {
  const fmt = String(format || 'srt').toLowerCase().replace(/^\./, '');
  if (fmt === 'ass' || fmt === 'ssa') return toAss(cues, styleOpts);
  if (fmt === 'vtt') return toVtt(cues);
  if (fmt === 'lrc') return toLrc(cues);
  if (fmt === 'txt') return toTxt(cues);
  return toSrt(cues);
}

/**
 * Batch time-offset shift (+/- ms). Preserves cue duration when clamping startMs to 0.
 */
function shiftCues(cues, offsetMs) {
  const delta = Math.round(Number(offsetMs) || 0);
  const list = normalizeCues(cues);
  if (!delta) return list;
  return normalizeCues(list.map((c) => {
    const dur = Math.max(50, c.endMs - c.startMs);
    const nextStart = Math.max(0, c.startMs + delta);
    const nextEnd = Math.max(nextStart + 50, c.endMs + delta);
    return Object.assign({}, c, {
      startMs: nextStart,
      endMs: c.startMs + delta < 0 ? Math.max(nextStart + 50, Math.min(nextEnd, nextStart + dur)) : nextEnd
    });
  }));
}

/**
 * Merge 2 subtitle tracks into 1 bilingual cue list.
 * - mode: 'time' (default, matches best time-overlapping secondary cue) or 'index' (1:1 by index)
 */
function mergeBilingual(primaryCues, secondaryCues, options) {
  const o = options || {};
  const mode = String(o.mode || 'time');
  const toleranceMs = Math.max(0, Number(o.toleranceMs !== undefined ? o.toleranceMs : 500));
  const primary = normalizeCues(primaryCues);
  const secondary = normalizeCues(secondaryCues);

  if (mode === 'index') {
    const len = Math.max(primary.length, secondary.length);
    const merged = [];
    for (let i = 0; i < len; i++) {
      const p = primary[i];
      const s = secondary[i];
      if (p && s) {
        merged.push({
          startMs: p.startMs,
          endMs: p.endMs,
          text: p.text,
          secondaryText: s.text
        });
      } else if (p) {
        merged.push({ startMs: p.startMs, endMs: p.endMs, text: p.text });
      } else if (s) {
        merged.push({ startMs: s.startMs, endMs: s.endMs, text: s.text });
      }
    }
    return normalizeCues(merged);
  }

  // Time-overlap matching
  return normalizeCues(primary.map((p) => {
    let best = null;
    let bestOverlap = 0;
    for (const s of secondary) {
      const overlap = Math.min(p.endMs, s.endMs) - Math.max(p.startMs, s.startMs);
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        best = s;
      }
    }
    if (!best && toleranceMs > 0) {
      const pMid = (p.startMs + p.endMs) / 2;
      let bestDist = toleranceMs;
      for (const s of secondary) {
        const sMid = (s.startMs + s.endMs) / 2;
        const dist = Math.abs(pMid - sMid);
        if (dist <= bestDist) {
          bestDist = dist;
          best = s;
        }
      }
    }
    return Object.assign({}, p, best ? { secondaryText: best.text } : {});
  }));
}

/**
 * Split full Chinese/English narration text into subtitle-sized clauses by punctuation.
 */
function splitScriptClauses(scriptText, options) {
  const o = options || {};
  const maxChars = Math.max(8, Number(o.maxCharsPerLine) || 26);
  const raw = stripBom(scriptText).trim();
  if (!raw) return [];

  const clauses = [];
  const paragraphs = raw.split(/\n+/).map((p) => p.trim()).filter(Boolean);

  for (const para of paragraphs) {
    // Split on CJK punctuation or English sentence/clause punctuation followed by whitespace or end
    // Avoid splitting decimal numbers like 3.14
    const parts = [];
    let current = '';
    for (let i = 0; i < para.length; i++) {
      const ch = para[i];
      const prev = i > 0 ? para[i - 1] : '';
      const next = i + 1 < para.length ? para[i + 1] : '';
      current += ch;

      const isCjkBreak = '。！？；，、…'.includes(ch);
      const isAsciiEnd = ('.!?;,'.includes(ch))
        && !(/\d/.test(prev) && /\d/.test(next))
        && (next === '' || /\s/.test(next));

      if (isCjkBreak || isAsciiEnd) {
        // Consume trailing closing quotes/ellipsis
        while (i + 1 < para.length && '”’"」』）)…。!？?'.includes(para[i + 1])) {
          i++;
          current += para[i];
        }
        const trimmed = current.trim();
        if (trimmed) parts.push(trimmed);
        current = '';
      }
    }
    if (current.trim()) parts.push(current.trim());

    for (const part of parts) {
      // Weight Latin words slightly lighter than CJK characters
      const cjkCount = (part.match(/[\u4e00-\u9fff]/g) || []).length;
      const limit = cjkCount >= part.length * 0.3 ? maxChars : Math.round(maxChars * 1.9);
      if (part.length <= limit) {
        clauses.push(part);
      } else {
        // Wrap long clause cleanly on spaces (for English) or fixed width (for CJK)
        if (cjkCount < part.length * 0.3 && part.includes(' ')) {
          const words = part.split(/\s+/);
          let line = '';
          for (const w of words) {
            if (line && (line.length + 1 + w.length) > limit) {
              clauses.push(line);
              line = w;
            } else {
              line = line ? `${line} ${w}` : w;
            }
          }
          if (line) clauses.push(line);
        } else {
          for (let pos = 0; pos < part.length; pos += limit) {
            clauses.push(part.slice(pos, pos + limit).trim());
          }
        }
      }
    }
  }

  return clauses.filter(Boolean);
}

function clauseWeight(text) {
  const s = String(text || '').trim();
  if (!s) return 1;
  // Spoken duration weight: CJK char ≈ 1.0, ASCII alnum ≈ 0.45, punctuation ≈ 0.25
  let w = 0;
  for (const ch of s) {
    if (/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(ch)) w += 1.0;
    else if (/[a-zA-Z0-9]/.test(ch)) w += 0.45;
    else if (!/\s/.test(ch)) w += 0.25;
  }
  return Math.max(1, w);
}

/**
 * Align pasted narration script text proportionally across detected VAD speech segments.
 */
function alignScriptToSegments(scriptText, segments, options) {
  const clauses = splitScriptClauses(scriptText, options);
  const segs = normalizeCues(segments || []);
  if (!clauses.length) return segs;
  if (!segs.length) {
    // Fallback when user aligns script without VAD segments yet
    let cursor = 0;
    return normalizeCues(clauses.map((text) => {
      const dur = Math.max(1200, Math.min(6000, Math.round(clauseWeight(text) * 260)));
      const item = { startMs: cursor, endMs: cursor + dur, text };
      cursor += dur + 150;
      return item;
    }));
  }

  // Exact 1-to-1 match
  if (clauses.length === segs.length) {
    return normalizeCues(segs.map((seg, i) => Object.assign({}, seg, { text: clauses[i] })));
  }

  // Fewer clauses than segments: group contiguous segments proportionally to each clause
  if (clauses.length < segs.length) {
    const weights = clauses.map(clauseWeight);
    const totalWeight = weights.reduce((a, b) => a + b, 0);
    const totalSegDur = segs.reduce((a, s) => a + (s.endMs - s.startMs), 0);

    const out = [];
    let segIdx = 0;
    let accWeight = 0;

    for (let ci = 0; ci < clauses.length; ci++) {
      accWeight += weights[ci];
      const remainingClauses = clauses.length - ci - 1;
      const targetDur = (accWeight / totalWeight) * totalSegDur;
      const groupStart = segIdx;
      let groupEnd = segIdx;

      if (ci === clauses.length - 1) {
        groupEnd = segs.length - 1;
      } else {
        let coveredDur = 0;
        for (let k = 0; k <= groupEnd; k++) coveredDur += (segs[k].endMs - segs[k].startMs);
        while (groupEnd + 1 < segs.length - remainingClauses) {
          const nextDur = coveredDur + (segs[groupEnd + 1].endMs - segs[groupEnd + 1].startMs);
          if (Math.abs(nextDur - targetDur) <= Math.abs(coveredDur - targetDur)) {
            groupEnd++;
            coveredDur = nextDur;
          } else {
            break;
          }
        }
      }

      out.push({
        startMs: segs[groupStart].startMs,
        endMs: segs[groupEnd].endMs,
        text: clauses[ci]
      });
      segIdx = groupEnd + 1;
    }
    return normalizeCues(out);
  }

  // More clauses than segments: distribute clauses across segments proportionally by duration,
  // then subdivide each segment proportionally by clause weight.
  const segDurs = segs.map((s) => Math.max(100, s.endMs - s.startMs));
  const totalDur = segDurs.reduce((a, b) => a + b, 0);
  const clauseWeights = clauses.map(clauseWeight);
  const totalWeight = clauseWeights.reduce((a, b) => a + b, 0);

  // Assign each clause to a segment bucket so every segment gets at least 1 clause
  const buckets = segs.map(() => []);
  let cursor = 0;
  let cumDur = 0;
  let cumWeight = 0;

  for (let si = 0; si < segs.length; si++) {
    cumDur += segDurs[si];
    const targetWeight = (cumDur / totalDur) * totalWeight;
    const remainingSegs = segs.length - si - 1;

    if (si === segs.length - 1) {
      while (cursor < clauses.length) {
        buckets[si].push(clauses[cursor]);
        cumWeight += clauseWeights[cursor];
        cursor++;
      }
    } else {
      // Ensure at least 1 clause in this segment
      buckets[si].push(clauses[cursor]);
      cumWeight += clauseWeights[cursor];
      cursor++;

      while (cursor < clauses.length - remainingSegs) {
        const nextW = cumWeight + clauseWeights[cursor];
        if (Math.abs(nextW - targetWeight) < Math.abs(cumWeight - targetWeight)) {
          buckets[si].push(clauses[cursor]);
          cumWeight = nextW;
          cursor++;
        } else {
          break;
        }
      }
    }
  }

  const aligned = [];
  for (let si = 0; si < segs.length; si++) {
    const seg = segs[si];
    const items = buckets[si];
    const segDur = seg.endMs - seg.startMs;
    const wList = items.map(clauseWeight);
    const wSum = wList.reduce((a, b) => a + b, 0);
    let t = seg.startMs;

    for (let j = 0; j < items.length; j++) {
      const isLast = j === items.length - 1;
      const sliceDur = isLast ? (seg.endMs - t) : Math.max(80, Math.round(segDur * (wList[j] / wSum)));
      const endMs = isLast ? seg.endMs : Math.min(seg.endMs - 50 * (items.length - 1 - j), t + sliceDur);
      aligned.push({
        startMs: Math.round(t),
        endMs: Math.max(Math.round(t) + 50, Math.round(endMs)),
        text: items[j]
      });
      t = endMs;
    }
  }

  return normalizeCues(aligned);
}

module.exports = {
  formatSrtTime,
  formatVttTime,
  formatAssTime,
  formatLrcTime,
  parseTimestamp,
  normalizeCues,
  detectFormat,
  parseSrt,
  parseVtt,
  parseAss,
  parseLrc,
  parseTxt,
  parseSubtitles,
  hexToAssColor,
  toSrt,
  toVtt,
  toAss,
  toLrc,
  toTxt,
  serializeSubtitles,
  shiftCues,
  mergeBilingual,
  splitScriptClauses,
  alignScriptToSegments
};
