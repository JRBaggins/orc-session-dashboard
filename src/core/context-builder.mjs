// Reconstructs per-turn Context Window (7 categories + remaining space), treemap items,
// and paginated full raw content details for any clicked context item.
import { getContextWindowLimit } from './pricing.mjs';
import { estimateTextTokens, healthStatusForRatio, totalPromptTokens } from './tokens.mjs';

export const CONTEXT_CATEGORIES = [
  { id: 'system', color: '#7c3aed', darkColor: '#a78bfa', tint: '#f3effd', darkTint: '#2f2b3d' },
  { id: 'tools', color: '#0891b2', darkColor: '#22d3ee', tint: '#e8f5f9', darkTint: '#23363b' },
  { id: 'skills', color: '#64748b', darkColor: '#94a3b8', tint: '#f0f2f5', darkTint: '#2f3237' },
  { id: 'memory', color: '#d97706', darkColor: '#fbbf24', tint: '#fcf2e8', darkTint: '#3a3428' },
  { id: 'files', color: '#059669', darkColor: '#34d399', tint: '#e6f5f0', darkTint: '#253632' },
  { id: 'tool_results', color: '#ea580c', darkColor: '#fdba74', tint: '#fdefe8', darkTint: '#3b302a' },
  { id: 'conversation', color: '#2563eb', darkColor: '#60a5fa', tint: '#eaeffd', darkTint: '#29303d' },
];

const CATEGORY_ORDER = new Map(CONTEXT_CATEGORIES.map((c, idx) => [c.id, idx]));
const DEFAULT_LIMIT_BYTES = 620 * 1024;
const HARD_MAX_BYTES = 650 * 1024;

function utf8Len(str) {
  return Buffer.byteLength(String(str ?? ''), 'utf8');
}

function clipMeta(str, maxLen = 256) {
  const s = String(str ?? '');
  return s.length <= maxLen ? s : `${s.slice(0, maxLen - 1)}\u2026`;
}

function sliceUtf8Range(buf, startByte, maxBytes) {
  let start = Math.max(0, Math.min(buf.length, startByte));
  while (start > 0 && start < buf.length && (buf[start] & 0xc0) === 0x80) start -= 1;
  let end = Math.min(buf.length, start + Math.max(1, maxBytes));
  while (end > start && end < buf.length && (buf[end] & 0xc0) === 0x80) end -= 1;
  return { start, end, text: buf.subarray(start, end).toString('utf8') };
}

function collectTurnEvents(parsed, turn) {
  const events = [];
  const cursorLimit = Number.isFinite(turn.eventCursor) ? turn.eventCursor : (parsed.contextEvents?.length ?? 0);

  if (turn.shapeHash && parsed.shapes && parsed.shapes[turn.shapeHash]) {
    const shape = parsed.shapes[turn.shapeHash];
    for (const ev of shape.systemEvents || []) events.push(ev);
    for (const ev of shape.toolEvents || []) events.push(ev);
  }

  for (const ev of parsed.contextEvents || []) {
    if (ev.cursor < cursorLimit) {
      events.push(ev);
    }
  }

  return events;
}

function computeHarnessBaseline(parsed, events, turn) {
  const promptTok = totalPromptTokens(turn.usage);
  if (promptTok <= 0) return null;

  const hasExplicitSystem = events.some((e) => e.category === 'system' && e.groupKey.startsWith('system:') && e.groupKey !== 'system:metadata' && e.groupKey !== 'system:messages');
  const hasExplicitTools = events.some((e) => e.category === 'tools');
  if (hasExplicitSystem && hasExplicitTools) return null;

  // Estimate baseline from Turn 1's actual prompt minus Turn 1's visible content (fallback to current turn if single-turn).
  const firstTurn = parsed.turns?.[0];
  const refTurn = firstTurn && totalPromptTokens(firstTurn.usage) > 0 ? firstTurn : turn;
  const refEvents = firstTurn === refTurn ? collectTurnEvents(parsed, refTurn) : events;
  const refPrompt = totalPromptTokens(refTurn.usage);
  const refVisible = refEvents.reduce((acc, e) => acc + (e.tokens || 0), 0);
  const delta = refPrompt - refVisible;
  if (delta <= 300) return null;

  const agentLabel =
    parsed.agentKind === 'agy' ? 'Antigravity' : parsed.agentKind === 'claude' ? 'Claude Code' : 'Codex';
  const note =
    `${agentLabel} does not write its built-in harness system prompt and tool declaration schemas verbatim into the session transcript.\n\n` +
    `Estimated baseline tokens: ${delta.toLocaleString()} tokens\n` +
    `Derived from first priced turn prompt (${refPrompt.toLocaleString()} tokens) minus visible transcript blocks (${refVisible.toLocaleString()} tokens).\n` +
    `Observed tool names in this session: ${[...new Set((parsed.contextEvents || []).filter((e) => e.roleOrTool && e.category !== 'conversation' && e.category !== 'system').map((e) => e.roleOrTool))].sort().join(', ') || 'none yet'}.`;

  return {
    category: 'system',
    groupKey: 'system:harness-baseline',
    title: `${agentLabel} system prompt & tools`,
    badge: 'system',
    timestampMs: refTurn.timestampMs ?? null,
    roleOrTool: 'system',
    meta: 'estimated baseline',
    error: false,
    tokens: delta,
    fixed: true,
    content: note,
  };
}

function groupEvents(events) {
  const map = new Map();
  for (const ev of events) {
    const key = ev.groupKey || `${ev.category}:${ev.title}`;
    let group = map.get(key);
    if (!group) {
      group = {
        itemId: key,
        category: ev.category,
        title: ev.title,
        badge: ev.badge || ev.category,
        count: 0,
        errorCount: 0,
        rawTokens: 0,
        fixed: Boolean(ev.fixed),
        preview: '',
        entries: [],
      };
      map.set(key, group);
    }
    group.count += 1;
    if (ev.error) group.errorCount += 1;
    group.rawTokens += ev.tokens || estimateTextTokens(ev.content);
    if (ev.fixed) group.fixed = true;
    if (!group.preview && ev.content) {
      group.preview = String(ev.content).replace(/\s+/g, ' ').trim().slice(0, 120);
    }
    group.entries.push(ev);
  }
  return [...map.values()];
}

function scaleGroupsToTarget(groups, targetTokens) {
  if (groups.length === 0) return;
  const fixedTotal = groups.filter((g) => g.fixed).reduce((sum, g) => sum + g.rawTokens, 0);
  const flexGroups = groups.filter((g) => !g.fixed);
  const rawFlexTotal = flexGroups.reduce((sum, g) => sum + g.rawTokens, 0);

  if (targetTokens <= 0) {
    for (const g of groups) g.tokens = Math.max(0, Math.round(g.rawTokens));
    return;
  }

  // If fixed baseline alone exceeds targetTokens (e.g. compaction occurred later), scale everything proportionally
  if (fixedTotal >= targetTokens || flexGroups.length === 0 || rawFlexTotal <= 0) {
    const grandTotal = groups.reduce((sum, g) => sum + g.rawTokens, 0);
    if (grandTotal <= 0) {
      const share = Math.floor(targetTokens / groups.length);
      groups.forEach((g, idx) => {
        g.tokens = idx === 0 ? targetTokens - share * (groups.length - 1) : share;
      });
      return;
    }
    distributeLargestRemainder(groups, targetTokens, (g) => g.rawTokens / grandTotal);
    return;
  }

  for (const g of groups) {
    if (g.fixed) g.tokens = Math.round(g.rawTokens);
  }
  const remainingTarget = Math.max(0, Math.round(targetTokens) - Math.round(fixedTotal));
  distributeLargestRemainder(flexGroups, remainingTarget, (g) => g.rawTokens / rawFlexTotal);
}

function distributeLargestRemainder(items, targetInt, weightFn) {
  const exacts = items.map((item) => ({
    item,
    exact: targetInt * weightFn(item),
  }));
  let floorSum = 0;
  for (const row of exacts) {
    row.floor = Math.floor(row.exact);
    row.rem = row.exact - row.floor;
    floorSum += row.floor;
  }
  let remainder = targetInt - floorSum;
  exacts.sort((a, b) => b.rem - a.rem);
  for (let i = 0; i < exacts.length; i++) {
    exacts[i].item.tokens = exacts[i].floor + (i < remainder ? 1 : 0);
  }
}

export function buildTurnContext(parsed, turn, { catalog = null } = {}) {
  const events = collectTurnEvents(parsed, turn);
  const baseline = computeHarnessBaseline(parsed, events, turn);
  if (baseline) events.unshift(baseline);

  const groups = groupEvents(events);
  const actualUsed = totalPromptTokens(turn.usage);
  const estimated = actualUsed <= 0;
  const rawTotal = groups.reduce((sum, g) => sum + g.rawTokens, 0);
  const usedTokens = actualUsed > 0 ? actualUsed : Math.round(rawTotal);

  scaleGroupsToTarget(groups, actualUsed);

  const maxTokens = getContextWindowLimit(turn.model, usedTokens, parsed.contextWindowLimit, { catalog });
  const remainingTokens = Math.max(0, maxTokens - usedTokens);
  const usedRatio = maxTokens > 0 ? Math.min(1, usedTokens / maxTokens) : 0;
  const cacheRead = turn.usage?.cacheRead ?? 0;
  const cacheWrite = turn.usage?.cacheWrite ?? 0;
  const uncachedInput = turn.usage?.input ?? 0;
  const cacheHit = usedTokens > 0 && !estimated ? Math.min(1, cacheRead / usedTokens) : 0;

  const catTotals = Object.fromEntries(CONTEXT_CATEGORIES.map((c) => [c.id, 0]));
  for (const g of groups) {
    if (Object.hasOwn(catTotals, g.category)) {
      catTotals[g.category] += g.tokens;
    } else {
      catTotals.tool_results += g.tokens;
    }
  }

  const items = groups
    .map((g) => ({
      itemId: g.itemId,
      category: g.category,
      title: g.title,
      badge: g.badge,
      count: g.count,
      errorCount: g.errorCount,
      tokens: g.tokens,
      shareOfUsed: usedTokens > 0 ? g.tokens / usedTokens : 0,
      shareOfWindow: maxTokens > 0 ? g.tokens / maxTokens : 0,
      preview: g.preview,
    }))
    .sort((a, b) => {
      if (b.tokens !== a.tokens) return b.tokens - a.tokens;
      if (a.category === 'conversation' && b.category === 'conversation') {
        const ra = /^round:(\d+)$/.exec(String(a.itemId || ''));
        const rb = /^round:(\d+)$/.exec(String(b.itemId || ''));
        if (ra && rb && Number(ra[1]) !== Number(rb[1])) return Number(rb[1]) - Number(ra[1]);
      }
      return (CATEGORY_ORDER.get(a.category) ?? 99) - (CATEGORY_ORDER.get(b.category) ?? 99);
    });

  const categories = CONTEXT_CATEGORIES.map((c) => ({
    id: c.id,
    color: c.color,
    darkColor: c.darkColor,
    tint: c.tint,
    darkTint: c.darkTint,
    tokens: catTotals[c.id] ?? 0,
    ratio: maxTokens > 0 ? (catTotals[c.id] ?? 0) / maxTokens : 0,
  }));

  const roundCount = groups.filter((g) => g.category === 'conversation').length;

  return {
    usedTokens,
    maxTokens,
    remainingTokens,
    usedRatio,
    health: healthStatusForRatio(usedRatio),
    estimated,
    promptCache: {
      hitRate: cacheHit,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      newInputTokens: uncachedInput,
    },
    categories,
    items,
    roundCount,
    totalItems: items.length,
  };
}

export function buildContextItemDetail(
  parsed,
  turn,
  itemId,
  { offset = 0, byteOffset = 0, limitBytes = DEFAULT_LIMIT_BYTES } = {}
) {
  const events = collectTurnEvents(parsed, turn);
  const baseline = computeHarnessBaseline(parsed, events, turn);
  if (baseline) events.unshift(baseline);

  const groups = groupEvents(events);
  const actualUsed = totalPromptTokens(turn.usage);
  scaleGroupsToTarget(groups, actualUsed);

  const group = groups.find((g) => g.itemId === itemId);
  if (!group) {
    return null;
  }

  const cap = Math.max(16 * 1024, Math.min(HARD_MAX_BYTES, Number(limitBytes) || DEFAULT_LIMIT_BYTES));
  const startIdx = Math.max(0, Math.min(group.entries.length, Number(offset) || 0));
  let curByteOffset = Math.max(0, Number(byteOffset) || 0);
  const entries = [];
  let bytes = 0;
  let idx = startIdx;
  let nextOffset = startIdx;
  let nextByteOffset = 0;
  let hasMore = false;

  while (idx < group.entries.length) {
    const ev = group.entries[idx];
    const remainingBudget = cap - bytes;
    if (entries.length > 0 && remainingBudget < 2048) {
      hasMore = true;
      nextOffset = idx;
      nextByteOffset = curByteOffset;
      break;
    }

    const fullBuf = Buffer.from(String(ev.content ?? ''), 'utf8');
    const safeTitle = clipMeta(ev.title, 256);
    const safeRole = clipMeta(ev.roleOrTool ?? '', 128);
    const safeMeta = clipMeta(ev.meta ?? '', 512);
    const entryTokens = ev.tokens || estimateTextTokens(ev.content);

    // Move a subsequent multi-chunk/large entry whole onto the next page rather than slicing it unnecessarily.
    const roughFullBytes = fullBuf.length - curByteOffset + 1024;
    if (entries.length > 0 && roughFullBytes > remainingBudget) {
      hasMore = true;
      nextOffset = idx;
      nextByteOffset = curByteOffset;
      break;
    }

    // Account for JSON escaping overhead (quotes/newlines/control chars can expand bytes up to 6x).
    const maxBudget = entries.length === 0 ? Math.max(8192, cap - 2048) : remainingBudget;
    let sliceMax = Math.max(256, Math.min(fullBuf.length - curByteOffset, maxBudget));
    let entryObj = null;
    let entrySize = 0;
    let endByte = curByteOffset;

    for (let attempt = 0; attempt < 8; attempt++) {
      const sliced = sliceUtf8Range(fullBuf, curByteOffset, sliceMax);
      endByte = sliced.end;
      const isTruncated = sliced.start > 0 || sliced.end < fullBuf.length;
      entryObj = {
        index: idx + 1,
        title: safeTitle,
        timestampMs: ev.timestampMs ?? null,
        roleOrTool: safeRole,
        meta: safeMeta,
        error: ev.error === true,
        tokens: entryTokens,
        truncated: isTruncated,
        byteStart: sliced.start,
        byteEnd: sliced.end,
        totalBytes: fullBuf.length,
        content: sliced.text,
      };
      entrySize = utf8Len(JSON.stringify(entryObj));
      if (entrySize <= maxBudget || sliced.end <= sliced.start) break;
      const ratio = Math.max(0.2, (maxBudget - 512) / entrySize);
      sliceMax = Math.max(64, Math.floor((sliced.end - sliced.start) * ratio));
    }

    if (entries.length > 0 && bytes + entrySize > cap) {
      hasMore = true;
      nextOffset = idx;
      nextByteOffset = curByteOffset;
      break;
    }

    entries.push(entryObj);
    bytes += entrySize;

    if (endByte < fullBuf.length) {
      hasMore = true;
      nextOffset = idx;
      nextByteOffset = endByte;
      break;
    }

    curByteOffset = 0;
    idx += 1;
    nextOffset = idx;
    nextByteOffset = 0;
  }

  return {
    itemId: group.itemId,
    category: group.category,
    title: clipMeta(group.title, 256),
    badge: clipMeta(group.badge, 64),
    count: group.count,
    errorCount: group.errorCount,
    tokens: group.tokens,
    totalEntries: group.entries.length,
    offset: startIdx,
    byteOffset: Math.max(0, Number(byteOffset) || 0),
    hasMore: hasMore || nextOffset < group.entries.length,
    nextOffset,
    nextByteOffset,
    entries,
  };
}
