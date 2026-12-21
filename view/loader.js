// Pure HTML renderers for domain-native loading animations.
// Zero DOM dependencies; directly unit-testable in Node.
import { esc } from './format.js';

export const LOADING_STAGE_DELAYS_MS = [0, 900, 2100, 3600];

const SPECTRUM_CLASSES = [
  'k-system',
  'k-tools',
  'k-skills',
  'k-memory',
  'k-files',
  'k-tool_results',
  'k-conversation',
];

const MINI_TREEMAP_TILES = [
  { cls: 'k-system', x: 0, y: 0, w: 19, h: 62, i: 0 },
  { cls: 'k-skills', x: 0, y: 62, w: 19, h: 38, i: 1 },
  { cls: 'k-tools', x: 19, y: 0, w: 15, h: 56, i: 2 },
  { cls: 'k-memory', x: 19, y: 56, w: 15, h: 44, i: 3 },
  { cls: 'k-tool_results', x: 34, y: 0, w: 28, h: 100, i: 4 },
  { cls: 'k-files', x: 62, y: 0, w: 16, h: 48, i: 5 },
  { cls: 'k-conversation', x: 62, y: 48, w: 16, h: 52, i: 6 },
  { cls: 'k-remaining loader-free', x: 78, y: 0, w: 22, h: 100, i: 7 },
];

function renderSpectrumDotsHtml() {
  return `<div class="loader-spectrum" aria-hidden="true">${SPECTRUM_CLASSES
    .map((cls, i) => `<span class="loader-dot ${cls}" style="--i:${i};"></span>`)
    .join('')}</div>`;
}

export function resolveLoadingStageText(t, stageIndex = 0) {
  const stages = Array.isArray(t?.loadingStages) ? t.loadingStages : [];
  if (stages.length === 0) return String(t?.loading ?? '');
  const raw = Number(stageIndex);
  const idx = Number.isFinite(raw) ? Math.max(0, Math.min(stages.length - 1, Math.floor(raw))) : 0;
  return String(stages[idx] ?? t?.loading ?? '');
}

export function renderInitialLoaderHtml(t, stageIndex = 0) {
  const tilesHtml = MINI_TREEMAP_TILES
    .map(
      (tile) =>
        `<span class="loader-tile ${tile.cls}" style="--x:${tile.x}%;--y:${tile.y}%;--w:${tile.w}%;--h:${tile.h}%;--i:${tile.i};"></span>`
    )
    .join('');

  const stageText = resolveLoadingStageText(t, stageIndex);
  const kpiCells = Array.from({ length: 5 }, (_, idx) => {
    const valW = idx === 0 ? 58 : idx === 1 ? 36 : idx === 2 ? 48 : idx === 3 ? 62 : 44;
    const subW = idx === 3 ? 76 : 68;
    return `
      <div class="kpi-cell loader-kpi-cell">
        <span class="skel-bar skel-sm" style="width:${idx === 2 ? 32 : 44}%;"></span>
        <span class="skel-bar skel-lg" style="width:${valW}%;"></span>
        <span class="skel-bar skel-xs" style="width:${subW}%;"></span>
      </div>
    `;
  }).join('');

  return `
    <div class="content-wrap loader-wrap" role="status" aria-live="polite">
      <section class="card loader-hero">
        <div class="loader-treemap" aria-hidden="true">
          ${tilesHtml}
          <span class="loader-scan"></span>
        </div>
        ${renderSpectrumDotsHtml()}
        <div class="loader-title">${esc(t?.loading ?? '')}</div>
        <div id="loader-stage-text" class="loader-stage">${esc(stageText)}</div>
      </section>
      <div class="loader-ambient" aria-hidden="true">
        <div class="kpi-strip loader-kpi-strip">${kpiCells}</div>
        <div class="card loader-preview-card">
          <div class="loader-preview-row">
            <span class="skel-bar skel-sm" style="width:28%;"></span>
            <span class="skel-bar skel-xs" style="width:18%;"></span>
            <span class="skel-bar skel-xs" style="width:12%;margin-left:auto;"></span>
          </div>
          <div class="loader-preview-row">
            <span class="skel-bar skel-xs" style="width:34%;"></span>
            <span class="skel-bar skel-xs" style="width:22%;"></span>
            <span class="skel-bar skel-xs" style="width:14%;margin-left:auto;"></span>
          </div>
          <div class="loader-preview-row">
            <span class="skel-bar skel-xs" style="width:24%;"></span>
            <span class="skel-bar skel-xs" style="width:26%;"></span>
            <span class="skel-bar skel-xs" style="width:11%;margin-left:auto;"></span>
          </div>
        </div>
      </div>
    </div>
  `;
}

export function renderDrawerLoaderHtml(t) {
  const widths = [
    ['92%', '74%', '86%', '52%'],
    ['84%', '66%'],
    ['78%', '58%', '44%'],
  ];
  const cardsHtml = widths
    .map(
      (lines, cardIdx) => `
        <div class="drawer-skel-card" style="--i:${cardIdx};">
          <div class="drawer-skel-head">
            <span class="skel-bar skel-sm" style="width:${cardIdx === 0 ? 42 : 34}%;"></span>
            <span class="skel-bar skel-xs" style="width:18%;"></span>
          </div>
          <div class="drawer-skel-body">
            ${lines.map((w) => `<span class="skel-bar skel-xs" style="width:${w};"></span>`).join('')}
          </div>
        </div>
      `
    )
    .join('');

  return `
    <div class="drawer-loader" role="status" aria-live="polite">
      <div class="drawer-loader-head">
        ${renderSpectrumDotsHtml()}
        <span class="loader-stage">${esc(t?.drawerLoading ?? '')}</span>
      </div>
      ${cardsHtml}
    </div>
  `;
}
