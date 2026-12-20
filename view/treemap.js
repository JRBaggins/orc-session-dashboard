// Squarified Treemap layout & HTML renderer for the Context Window card.
// Places used context items on the left and diagonal-hatched free space on the right,
// while keeping 1M-token windows legible.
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

const CAT_META = {
  system: { color: '#764fce', border: '#e4dafc', tint: '#f8f5fe', darkColor: '#c4b0fa', darkBorder: '#473675', darkTint: '#261f3b' },
  tools: { color: '#2794a8', border: '#cdeaf0', tint: '#f1f9fb', darkColor: '#7fd6e6', darkBorder: '#285966', darkTint: '#172d33' },
  skills: { color: '#747c89', border: '#dfe2e7', tint: '#f4f5f7', darkColor: '#b6beca', darkBorder: '#3f4550', darkTint: '#25282e' },
  memory: { color: '#cd8426', border: '#f5e0c0', tint: '#fdf7ee', darkColor: '#f0b86c', darkBorder: '#634720', darkTint: '#332617' },
  files: { color: '#19916b', border: '#c6ebd9', tint: '#effaf5', darkColor: '#6edbb6', darkBorder: '#255c49', darkTint: '#152e26' },
  tool_results: { color: '#d56132', border: '#f8d9c8', tint: '#fef5f0', darkColor: '#f5a382', darkBorder: '#693b28', darkTint: '#362119' },
  conversation: { color: '#416dda', border: '#cdddfd', tint: '#eef3fe', darkColor: '#9ab6fa', darkBorder: '#334e87', darkTint: '#1b2640' },
  remaining: { color: '#747c89', border: '#e4e4e8', tint: 'transparent', darkColor: '#9898a2', darkBorder: '#2f2f37', darkTint: 'transparent' },
};

/**
 * Formats an item's display label, localizing conversation rounds and suppressing
 * misleading `×N` call multipliers on conversation rounds.
 */
export function displayItemLabel(item, t, { includeCount = true } = {}) {
  const roundMatch = /^round:(\d+)$/.exec(String(item?.itemId || ''));
  if (roundMatch) {
    return typeof t.roundTitle === 'function' ? t.roundTitle(Number(roundMatch[1])) : `Round ${roundMatch[1]}`;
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
        const meta = CAT_META[it.category] || CAT_META.tool_results;
        const catLabel = t.categories[it.category] || it.category;
        const label = displayItemLabel(it, t, { includeCount: true });
        const style = `--cat-color:${meta.color};--cat-border:${meta.border};--cat-tint:${meta.tint};--cat-dark-color:${meta.darkColor};--cat-dark-border:${meta.darkBorder};--cat-dark-tint:${meta.darkTint};`;
        return `
          <button type="button" class="tm-grid-cell tm-cat-${esc(it.category)}" style="${style}" data-item-id="${esc(it.itemId)}" title="${esc(label)} · ${fmtTokens(it.tokens)} (${fmtPct(it.shareOfWindow, 1)})">
            <span class="tm-grid-name">${esc(label)}</span>
            <span class="tm-grid-meta">${fmtTokens(it.tokens)} · ${esc(catLabel)}</span>
          </button>
        `;
      })
      .join('');
    const remCell =
      showRemaining && context.remainingTokens > 0
        ? `<div class="tm-grid-cell tm-remaining-cell"><span class="tm-grid-name">${esc(t.remainingLabel)}</span><span class="tm-grid-meta">${fmtTokens(context.remainingTokens)} · ${fmtPct(context.remainingTokens / context.maxTokens, 0)}</span></div>`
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
      const meta = CAT_META[n.category] || CAT_META.tool_results;
      const denom = hasRemaining ? context.maxTokens : usedBasis;
      const pct = fmtPct(n.value / denom, n.value / denom < 0.05 ? 1 : 0);
      const catLabel = t.categories[n.category] || n.category;
      const showTitle = n.w >= 8 && n.h >= 14;
      const showSub = n.w >= 10 && n.h >= 22;
      const tooltip = `${n.title} · ${fmtTokens(n.value)} (${pct}) · ${catLabel}`;

      const style = `left:${n.x.toFixed(3)}%;top:${n.y.toFixed(3)}%;width:${n.w.toFixed(3)}%;height:${n.h.toFixed(3)}%;--cat-color:${meta.color};--cat-border:${meta.border};--cat-tint:${meta.tint};--cat-dark-color:${meta.darkColor};--cat-dark-border:${meta.darkBorder};--cat-dark-tint:${meta.darkTint};`;

      if (isRem) {
        return `<div class="tm-tile tm-remaining" style="${style}" title="${esc(tooltip)}">
          ${showTitle ? `<span class="tm-title">${esc(n.title)}</span>` : ''}
          ${showSub ? `<span class="tm-sub">${fmtTokens(n.value)} · ${pct}</span>` : ''}
        </div>`;
      }
      const attrs = n.clickable
        ? `data-item-id="${esc(n.id)}"`
        : n.isOther
          ? `data-filter-cat="${esc(n.filterCat)}"`
          : '';
      return `<button type="button" class="tm-tile tm-cat-${esc(n.category)}" style="${style}" ${attrs} title="${esc(tooltip)}">
        ${showTitle ? `<span class="tm-title">${esc(n.title)}</span>` : ''}
        ${showSub ? `<span class="tm-sub">${fmtTokens(n.value)} · ${esc(catLabel)}</span>` : ''}
      </button>`;
    })
    .join('');

  return `<div class="tm-canvas" role="group" aria-label="${esc(t.contextTitle)}">${tilesHtml}</div>`;
}
