// Squarified Treemap layout & HTML renderer for the Context Window card.
// Places used context items on the left and diagonal-hatched free space on the right,
// while keeping 1M-token windows legible. All colors bind via CSS .k-* classes.
import { esc, fmtPct, fmtTokens } from './format.js';

function worstAspect(row, sideLength) {
  if (!row.length || sideLength <= 0) return Infinity;
  let sum = 0;
  let min = Infinity;
  let max = 0;
  for (const r of row) {
    sum += r.area;
    if (r.area < min) min = r.area;
    if (r.area > max) max = r.area;
  }
  const s2 = sum * sum;
  const w2 = sideLength * sideLength;
  return Math.max((w2 * max) / s2, s2 / (w2 * min));
}

function layoutRow(row, rect, out) {
  const total = row.reduce((s, r) => s + r.area, 0);
  if (total <= 0) return rect;
  const horizontal = rect.w >= rect.h;
  if (horizontal) {
    const colW = total / rect.h;
    let y = rect.y;
    for (const r of row) {
      const h = r.area / colW;
      out.push({ ...r, x: rect.x, y, w: colW, h });
      y += h;
    }
    return { x: rect.x + colW, y: rect.y, w: Math.max(0, rect.w - colW), h: rect.h };
  }
  const rowH = total / rect.w;
  let x = rect.x;
  for (const r of row) {
    const w = r.area / rowH;
    out.push({ ...r, x, y: rect.y, w, h: rowH });
    x += w;
  }
  return { x: rect.x, y: rect.y + rowH, w: rect.w, h: Math.max(0, rect.h - rowH) };
}

export function computeSquarified(items, width = 100, height = 100) {
  const totalValue = items.reduce((s, it) => s + Math.max(0, it.value), 0);
  if (totalValue <= 0 || width <= 0 || height <= 0) return [];
  const scale = (width * height) / totalValue;
  const remaining = items
    .filter((it) => it.value > 0)
    .map((it) => ({ ...it, area: it.value * scale }))
    .sort((a, b) => b.area - a.area);

  const out = [];
  let rect = { x: 0, y: 0, w: width, h: height };
  let row = [];

  while (remaining.length > 0) {
    const side = Math.min(rect.w, rect.h);
    const next = remaining[0];
    if (row.length === 0 || worstAspect([...row, next], side) <= worstAspect(row, side)) {
      row.push(remaining.shift());
    } else {
      rect = layoutRow(row, rect, out);
      row = [];
    }
  }
  if (row.length > 0) layoutRow(row, rect, out);
  return out;
}

/**
 * Extracts numeric round index from a conversation item's `itemId` (`round:<n>`).
 */
export function extractRoundNumber(item) {
  const m = /^round:(\d+)$/.exec(String(item?.itemId || ''));
  return m ? Number(m[1]) : null;
}

/**
 * Filters context items for a tab and orders conversation rounds newest-first
 * so Round 1 appears at the bottom. Never mutates the input array.
 */
export function sortContextItemsForTab(items, category = 'all') {
  const list = Array.isArray(items) ? items : [];
  if (category === 'all') return list;
  const filtered = list.filter((it) => it.category === category);
  if (category === 'conversation') {
    return [...filtered].sort((a, b) => {
      const ra = extractRoundNumber(a);
      const rb = extractRoundNumber(b);
      if (ra !== null && rb !== null && ra !== rb) return rb - ra;
      if (ra !== null && rb === null) return -1;
      if (ra === null && rb !== null) return 1;
      return (b.tokens || 0) - (a.tokens || 0);
    });
  }
  return filtered;
}

/**
 * Formats an item's display label, localizing conversation rounds and suppressing
 * misleading `xN` call multipliers on conversation rounds.
 */
export function displayItemLabel(item, t, { includeCount = true } = {}) {
  const roundNum = extractRoundNumber(item);
  if (roundNum !== null) {
    return typeof t.roundTitle === 'function' ? t.roundTitle(roundNum) : `Round ${roundNum}`;
  }
  const base = String(item?.title || '');
  if (includeCount && item?.category !== 'conversation' && Number(item?.count) > 1) {
    return `${base} ×${item.count}`;
  }
  return base;
}

export function renderTreemapHtml({ context, t, viewMode = 'treemap', showRemaining = true }) {
  if (!context || context.maxTokens <= 0) return '';
  const items = Array.isArray(context.items) ? context.items : [];

  if (viewMode === 'grid') {
    const cells = items
      .filter((it) => it.tokens > 0)
      .slice(0, 24)
      .map((it) => {
        const catClass = `k-${esc(it.category || 'tool_results')}`;
        const catLabel = t.categories[it.category] || it.category;
        const label = displayItemLabel(it, t, { includeCount: true });
        return `
          <button type="button" class="tm-grid-cell ${catClass}" data-item-id="${esc(it.itemId)}" title="${esc(label)} · ${fmtTokens(it.tokens)} (${fmtPct(it.shareOfWindow, 1)})">
            <span class="tm-grid-name">${esc(label)}</span>
            <span class="tm-grid-meta">${fmtTokens(it.tokens)} · ${esc(catLabel)}</span>
          </button>
        `;
      })
      .join('');
    const remCell =
      showRemaining && context.remainingTokens > 0
        ? `<div class="tm-grid-cell tm-remaining-cell k-remaining"><span class="tm-grid-name">${esc(t.remainingLabel)}</span><span class="tm-grid-meta">${fmtTokens(context.remainingTokens)} · ${fmtPct(context.remainingTokens / context.maxTokens, 0)}</span></div>`
        : '';
    return `<div class="tm-grid">${cells}${remCell}</div>`;
  }

  // Group only very small items relative to USED tokens so individual 6K-8K files remain distinct tiles.
  const usedBasis = Math.max(1, context.usedTokens || items.reduce((s, x) => s + Math.max(0, x.tokens || 0), 0));
  const minTile = usedBasis * 0.02;
  const usedNodes = [];
  const smallByCat = new Map();

  for (const it of items) {
    if (it.tokens <= 0) continue;
    if (it.tokens >= minTile) {
      usedNodes.push({
        id: it.itemId,
        category: it.category,
        title: displayItemLabel(it, t, { includeCount: true }),
        value: it.tokens,
        clickable: true,
        isOther: false,
      });
    } else {
      const list = smallByCat.get(it.category) || [];
      list.push(it);
      smallByCat.set(it.category, list);
    }
  }
  for (const [cat, list] of smallByCat.entries()) {
    const sum = list.reduce((s, x) => s + x.tokens, 0);
    if (sum <= 0) continue;
    usedNodes.push({
      id: list.length === 1 ? list[0].itemId : `__other__:${cat}`,
      category: cat,
      title: list.length === 1 ? displayItemLabel(list[0], t, { includeCount: true }) : t.otherCount(list.length),
      value: sum,
      clickable: list.length === 1,
      isOther: list.length > 1,
      filterCat: cat,
    });
  }

  // Allocate left pane to used items (with readable floor on huge 1M windows) and right pane to free space.
  const hasRemaining = showRemaining && context.remainingTokens > 0;
  const rawPct = context.maxTokens > 0 ? (usedBasis / context.maxTokens) * 100 : 100;
  const usedPaneW = !hasRemaining ? 100 : usedNodes.length === 0 ? 0 : Math.min(92, Math.max(56, rawPct));

  const layout = usedNodes.length > 0 ? computeSquarified(usedNodes, usedPaneW, 100) : [];
  if (hasRemaining) {
    layout.push({
      id: '__remaining__',
      category: 'remaining',
      title: t.remainingLabel,
      value: context.remainingTokens,
      clickable: false,
      isOther: false,
      x: usedPaneW,
      y: 0,
      w: 100 - usedPaneW,
      h: 100,
    });
  }

  const tilesHtml = layout
    .map((n) => {
      const isRem = n.category === 'remaining';
      const denom = hasRemaining ? context.maxTokens : usedBasis;
      const pct = fmtPct(n.value / denom, n.value / denom < 0.05 ? 1 : 0);
      const catLabel = t.categories[n.category] || n.category;
      const isBare = n.w < 7 || n.h < 13;
      const isLow = !isBare && n.h < 22;
      const tooltip = `${n.title} · ${fmtTokens(n.value)} (${pct}) · ${catLabel}`;
      const sizeClass = isBare ? ' tm-bare' : isLow ? ' tm-low' : '';
      const catClass = `k-${esc(n.category || 'tool_results')}`;
      const style = `--x:${n.x.toFixed(3)}%;--y:${n.y.toFixed(3)}%;--w:${n.w.toFixed(3)}%;--h:${n.h.toFixed(3)}%;`;

      if (isRem) {
        return `<div class="tm-tile tm-remaining ${catClass}${sizeClass}" style="${style}" title="${esc(tooltip)}">
          <span class="tm-title">${esc(n.title)}</span>
          <span class="tm-sub">${fmtTokens(n.value)} · ${pct}</span>
        </div>`;
      }
      const attrs = n.clickable
        ? `data-item-id="${esc(n.id)}"`
        : n.isOther
          ? `data-filter-cat="${esc(n.filterCat)}"`
          : '';
      return `<button type="button" class="tm-tile ${catClass}${sizeClass}" style="${style}" ${attrs} title="${esc(tooltip)}">
        <span class="tm-title">${esc(n.title)}</span>
        <span class="tm-sub">${fmtTokens(n.value)} · ${esc(catLabel)}</span>
      </button>`;
    })
    .join('');

  return `<div class="tm-canvas" role="group" aria-label="${esc(t.contextTitle)}">${tilesHtml}</div>`;
}
