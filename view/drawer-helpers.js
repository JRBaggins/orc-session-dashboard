// Pure helpers for progressive, single-scroll context inspector drawer rendering.
// Zero DOM dependencies; directly unit-testable in Node.
import { esc } from './format.js';

export const DRAWER_BATCH_SIZE = 20;
export const SINGLE_ENTRY_AUTO_FULL_LINES = 200;
export const SINGLE_ENTRY_AUTO_FULL_CHARS = 32_000;
export const PREVIEW_MAX_LINES = 24;
export const PREVIEW_MAX_CHARS = 4_000;
export const MAX_HIGHLIGHTS_PER_ENTRY = 200;

function clampEndSurrogate(text, end) {
  if (end <= 0 || end >= text.length) return end;
  const prev = text.charCodeAt(end - 1);
  const cur = text.charCodeAt(end);
  if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
    return end - 1;
  }
  return end;
}

function clampStartSurrogate(text, start) {
  if (start <= 0 || start >= text.length) return start;
  const cur = text.charCodeAt(start);
  const prev = text.charCodeAt(start - 1);
  if (cur >= 0xdc00 && cur <= 0xdfff && prev >= 0xd800 && prev <= 0xdbff) {
    return start - 1;
  }
  return start;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function countLines(text) {
  const s = String(text ?? '');
  if (!s) return 0;
  let lines = 1;
  const limit = s.endsWith('\n') ? s.length - 1 : s.length;
  for (let i = 0; i < limit; i++) {
    if (s.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

export function summarizeEntryFirstLine(content, maxLen = 96) {
  const s = String(content ?? '');
  if (!s) return '';
  let i = 0;
  const len = s.length;
  while (i < len) {
    const nl = s.indexOf('\n', i);
    const end = nl === -1 ? len : nl;
    let sliceEnd = end;
    if (sliceEnd > i && s.charCodeAt(sliceEnd - 1) === 13) sliceEnd -= 1;
    // Scan only up to maxLen * 3 characters on the line to avoid scanning huge single-line blobs.
    const probe = s.slice(i, Math.min(sliceEnd, i + maxLen * 3));
    const collapsed = probe.replace(/\s+/g, ' ').trim();
    if (collapsed) {
      if (collapsed.length <= maxLen && sliceEnd <= i + maxLen * 3) return collapsed;
      const cut = clampEndSurrogate(collapsed, Math.max(0, maxLen - 1));
      return `${collapsed.slice(0, cut)}\u2026`;
    }
    if (nl === -1) break;
    i = nl + 1;
  }
  return '';
}

function countAndLocateMatches(raw, needle) {
  if (!needle) return { firstIdx: -1, matchCount: 0 };
  const lower = raw.toLowerCase();
  if (lower.length === raw.length) {
    let idx = lower.indexOf(needle);
    if (idx === -1) return { firstIdx: -1, matchCount: 0 };
    const firstIdx = idx;
    let count = 0;
    const step = Math.max(1, needle.length);
    while (idx !== -1 && count < 10_000) {
      count += 1;
      idx = lower.indexOf(needle, idx + step);
    }
    return { firstIdx, matchCount: count };
  }
  // Safe fallback for rare Unicode case-folding length changes.
  const re = new RegExp(escapeRegExp(needle), 'gi');
  let m = re.exec(raw);
  if (!m) return { firstIdx: -1, matchCount: 0 };
  const firstIdx = m.index;
  let count = 1;
  while (count < 10_000 && (m = re.exec(raw)) !== null) {
    count += 1;
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return { firstIdx, matchCount: count };
}

function findPreviewEnd(raw, maxLines, maxChars) {
  const charCap = Math.min(raw.length, maxChars);
  let lines = 0;
  for (let i = 0; i < charCap; i++) {
    if (raw.charCodeAt(i) === 10) {
      lines += 1;
      if (lines >= maxLines) {
        return clampEndSurrogate(raw, i);
      }
    }
  }
  return clampEndSurrogate(raw, charCap);
}

function findWindowAroundMatch(raw, firstIdx, matchLen, maxLines, maxChars) {
  const maxPreLines = Math.max(4, Math.floor(maxLines / 3));
  const maxPostLines = Math.max(8, maxLines - maxPreLines);
  const preChars = Math.min(600, Math.floor(maxChars * 0.25));
  let start = Math.max(0, firstIdx - preChars);
  let preLines = 0;
  for (let i = firstIdx - 1; i >= start; i--) {
    if (raw.charCodeAt(i) === 10) {
      preLines += 1;
      if (preLines > maxPreLines) {
        start = i + 1;
        break;
      }
    }
  }
  if (start > 0) {
    const prevNl = raw.indexOf('\n', start);
    if (prevNl !== -1 && prevNl < firstIdx) {
      start = prevNl + 1;
    }
  }
  start = clampStartSurrogate(raw, start);

  const minEnd = Math.min(raw.length, firstIdx + matchLen);
  const hardEnd = Math.min(raw.length, Math.max(minEnd, start + maxChars));
  let end = hardEnd;
  let postLines = 0;
  for (let i = minEnd; i < hardEnd; i++) {
    if (raw.charCodeAt(i) === 10) {
      postLines += 1;
      if (postLines >= maxPostLines) {
        end = i;
        break;
      }
    }
  }
  end = clampEndSurrogate(raw, Math.max(minEnd, end));
  return { start, end };
}

export function computeEntrySlice(content, { expandedFull = false, singleEntry = false, query = '' } = {}) {
  const raw = String(content ?? '');
  const totalChars = raw.length;
  const totalLines = countLines(raw);
  const q = String(query ?? '').trim();
  const needle = q.toLowerCase();
  const { firstIdx, matchCount } = countAndLocateMatches(raw, needle);

  const autoFullSingle =
    singleEntry && totalLines <= SINGLE_ENTRY_AUTO_FULL_LINES && totalChars <= SINGLE_ENTRY_AUTO_FULL_CHARS;
  const fitsPreview = totalLines <= PREVIEW_MAX_LINES && totalChars <= PREVIEW_MAX_CHARS;

  if (expandedFull || autoFullSingle || fitsPreview) {
    return {
      text: raw,
      isFolded: false,
      shownLines: totalLines,
      totalLines,
      totalChars,
      matchCount,
      startOffset: 0,
    };
  }

  const defaultEnd = findPreviewEnd(raw, PREVIEW_MAX_LINES, PREVIEW_MAX_CHARS);
  if (needle && firstIdx >= defaultEnd) {
    const { start, end } = findWindowAroundMatch(raw, firstIdx, q.length, PREVIEW_MAX_LINES, PREVIEW_MAX_CHARS);
    const slice = raw.slice(start, end);
    return {
      text: slice,
      isFolded: true,
      shownLines: countLines(slice),
      totalLines,
      totalChars,
      matchCount,
      startOffset: start,
    };
  }

  const slice = raw.slice(0, defaultEnd);
  return {
    text: slice,
    isFolded: true,
    shownLines: countLines(slice),
    totalLines,
    totalChars,
    matchCount,
    startOffset: 0,
  };
}

function splitsSurrogatePair(text, start, end) {
  if (start > 0 && start < text.length) {
    const prev = text.charCodeAt(start - 1);
    const cur = text.charCodeAt(start);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
      return true;
    }
  }
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const cur = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && cur >= 0xdc00 && cur <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function highlightEscapedHtml(rawText, query, maxMarks = MAX_HIGHLIGHTS_PER_ENTRY) {
  const raw = String(rawText ?? '');
  const q = String(query ?? '').trim();
  if (!q || maxMarks <= 0) return esc(raw);

  const lower = raw.toLowerCase();
  const needle = q.toLowerCase();
  let marks = 0;

  if (lower.length === raw.length) {
    let cursor = 0;
    let searchFrom = 0;
    let idx = lower.indexOf(needle, searchFrom);
    if (idx === -1) return esc(raw);
    const parts = [];
    const step = needle.length;
    let anyMarked = false;
    while (idx !== -1 && marks < maxMarks) {
      const end = idx + step;
      if (splitsSurrogatePair(raw, idx, end)) {
        searchFrom = idx + 1;
        idx = lower.indexOf(needle, searchFrom);
        continue;
      }
      if (idx > cursor) parts.push(esc(raw.slice(cursor, idx)));
      parts.push(`<mark class="hl">${esc(raw.slice(idx, end))}</mark>`);
      cursor = end;
      searchFrom = end;
      marks += 1;
      anyMarked = true;
      idx = lower.indexOf(needle, searchFrom);
    }
    if (!anyMarked) return esc(raw);
    if (cursor < raw.length) parts.push(esc(raw.slice(cursor)));
    return parts.join('');
  }

  const re = new RegExp(escapeRegExp(q), 'gi');
  const parts = [];
  let cursor = 0;
  let anyMarked = false;
  let m;
  while (marks < maxMarks && (m = re.exec(raw)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const end = m.index + m[0].length;
    if (splitsSurrogatePair(raw, m.index, end)) {
      re.lastIndex = m.index + 1;
      continue;
    }
    if (m.index > cursor) parts.push(esc(raw.slice(cursor, m.index)));
    parts.push(`<mark class="hl">${esc(m[0])}</mark>`);
    cursor = end;
    marks += 1;
    anyMarked = true;
  }
  if (!anyMarked) return esc(raw);
  if (cursor < raw.length) parts.push(esc(raw.slice(cursor)));
  return parts.join('');
}

export function filterDrawerEntries(entries, query) {
  const list = Array.isArray(entries) ? entries : [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return list;
  return list.filter(
    (e) =>
      String(e?.content ?? '').toLowerCase().includes(q) ||
      String(e?.title ?? '').toLowerCase().includes(q) ||
      String(e?.roleOrTool ?? '').toLowerCase().includes(q) ||
      String(e?.meta ?? '').toLowerCase().includes(q)
  );
}
