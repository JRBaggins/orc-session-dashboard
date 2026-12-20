// Controller for both right-sidebar panel (index.html) and full-tab editor (editor.html).
// Zero external dependencies; every untrusted string is rendered strictly via esc().
import {
  agentDisplayName,
  esc,
  fmtBytes,
  fmtClock,
  fmtCount,
  fmtCost,
  fmtDateTime,
  fmtDuration,
  fmtPct,
  fmtTokens,
  fmtTps,
} from './format.js';
import { resolveLang, STRINGS } from './i18n.js';
import { displayItemLabel, renderTreemapHtml } from './treemap.js';

const api = window.orca;
const appEl = document.getElementById('app');

const ICON_TREEMAP =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2" width="7.2" height="12" rx="1.6"/><rect x="10.2" y="2" width="4.3" height="6.2" rx="1.4"/><rect x="10.2" y="9.7" width="4.3" height="4.3" rx="1.4"/></svg>';
const ICON_GRID =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="2" width="3.5" height="3.5" rx="0.9"/><rect x="6.25" y="2" width="3.5" height="3.5" rx="0.9"/><rect x="11" y="2" width="3.5" height="3.5" rx="0.9"/><rect x="1.5" y="6.25" width="3.5" height="3.5" rx="0.9"/><rect x="6.25" y="6.25" width="3.5" height="3.5" rx="0.9"/><rect x="11" y="6.25" width="3.5" height="3.5" rx="0.9"/><rect x="1.5" y="10.5" width="3.5" height="3.5" rx="0.9"/><rect x="6.25" y="10.5" width="3.5" height="3.5" rx="0.9"/><rect x="11" y="10.5" width="3.5" height="3.5" rx="0.9"/></svg>';
const ICON_THEME_AUTO =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11Z" fill="currentColor"/></svg>';
const ICON_THEME_LIGHT =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
const ICON_THEME_DARK =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M12.7 9.9A5 5 0 0 1 6.1 3.3a5.5 5.5 0 1 0 6.6 6.6Z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>';

const state = {
  langOverride: null, // 'zh-CN' | 'en' | null (auto)
  themeOverride: null, // 'light' | 'dark' | null (auto / setting)
  includePredictions: null,
  selectedSessionId: null,
  selectedTurnId: null,
  turnFilter: 'all', // 'all' | 'chat' | 'errors'
  turnSearch: '',
  turnSort: 'newest', // 'newest' | 'oldest'
  contextView: 'treemap', // 'treemap' | 'grid'
  showRemainingInTreemap: true,
  contentCategory: 'all',
  showAllContents: false,
  showAllErrors: false,
  showModelTable: true,
  snapshot: null,
  turnContext: null,
  turnContextError: null,
  loading: false,
  error: null,
  pollTimer: null,
  turnReqSeq: 0,
  drawerReqSeq: 0,
  // Context Item Detail Drawer
  drawer: {
    open: false,
    loading: false,
    itemId: null,
    detail: null,
    error: null,
    search: '',
    collapsed: new Set(),
    copied: false,
  },
};

function currentLang() {
  if (state.langOverride) return state.langOverride;
  return resolveLang(state.snapshot?.settings?.language || 'auto', api?.locale || '');
}

function currentThemePref() {
  if (state.themeOverride === 'auto' || state.themeOverride === 'light' || state.themeOverride === 'dark') {
    return state.themeOverride;
  }
  const configured = state.snapshot?.settings?.theme;
  return configured === 'light' || configured === 'dark' ? configured : 'auto';
}

function applyTheme() {
  const pref = currentThemePref();
  if (pref === 'light' || pref === 'dark') {
    document.documentElement.dataset.theme = pref;
  } else {
    delete document.documentElement.dataset.theme;
  }
}

function tr() {
  return STRINGS[currentLang()] || STRINGS.en;
}

async function callWorker(name, input = {}, timeoutMs = 25000) {
  if (!api?.plugin?.request) {
    throw new Error('Orca plugin bridge is unavailable.');
  }
  return api.plugin.request(name, input, { timeoutMs });
}

function invalidateSelectionRequests({ close = true } = {}) {
  state.turnReqSeq += 1;
  state.drawerReqSeq += 1;
  if (close) {
    state.drawer.open = false;
    state.drawer.loading = false;
    state.drawer.detail = null;
    state.drawer.error = null;
  }
}

async function loadSnapshot({ preserveTurn = true, refreshContext = false } = {}) {
  if (state.loading) return;
  state.loading = true;
  try {
    const input = {};
    if (state.selectedSessionId) input.sessionId = state.selectedSessionId;
    if (typeof state.includePredictions === 'boolean') input.includePredictions = state.includePredictions;
    const snap = await callWorker('dashboard.snapshot', input);
    state.snapshot = snap;
    state.error = null;

    if (snap?.selectedSessionId) {
      const changedSession = state.selectedSessionId !== snap.selectedSessionId;
      state.selectedSessionId = snap.selectedSessionId;
      const turns = Array.isArray(snap.turns) ? snap.turns : [];
      const stillExists = preserveTurn && !changedSession && turns.some((t) => t.turnId === state.selectedTurnId);
      if (!stillExists) {
        invalidateSelectionRequests({ close: true });
        state.selectedTurnId = turns.length > 0 ? turns[turns.length - 1].turnId : null;
      }
      if (state.selectedTurnId && (!state.turnContext || state.turnContext.turnId !== state.selectedTurnId || refreshContext || changedSession)) {
        await loadTurnContext(state.selectedSessionId, state.selectedTurnId, { silent: true });
      }
    } else {
      invalidateSelectionRequests({ close: true });
      state.selectedTurnId = null;
      state.turnContext = null;
    }
  } catch (err) {
    state.error = `${err?.code ?? 'error'}: ${err?.message ?? err}`;
  } finally {
    state.loading = false;
    schedulePoll();
    render();
  }
}

async function loadTurnContext(sessionId, turnId, { silent = false } = {}) {
  if (!sessionId || !turnId) return;
  const seq = ++state.turnReqSeq;
  try {
    const res = await callWorker('dashboard.turnContext', { sessionId, turnId });
    if (seq !== state.turnReqSeq || state.selectedSessionId !== sessionId || state.selectedTurnId !== turnId) {
      return;
    }
    if (res?.error) {
      state.turnContext = null;
      state.turnContextError = res.error;
    } else {
      state.turnContext = res;
      state.turnContextError = null;
    }
  } catch (err) {
    if (seq !== state.turnReqSeq || state.selectedSessionId !== sessionId || state.selectedTurnId !== turnId) {
      return;
    }
    state.turnContextError = `${err?.code ?? 'error'}: ${err?.message ?? err}`;
  }
  if (!silent) render();
}

async function openContextItem(itemId, { append = false } = {}) {
  const reqSession = state.selectedSessionId;
  const reqTurn = state.selectedTurnId;
  if (!reqSession || !reqTurn || !itemId) return;
  const seq = ++state.drawerReqSeq;
  const d = state.drawer;
  if (!append) {
    d.open = true;
    d.loading = true;
    d.itemId = itemId;
    d.detail = null;
    d.error = null;
    d.search = '';
    d.collapsed = new Set();
    d.copied = false;
    render();
  } else {
    d.loading = true;
    render();
  }

  try {
    const offset = append && d.detail ? d.detail.nextOffset : 0;
    const byteOffset = append && d.detail ? d.detail.nextByteOffset || 0 : 0;
    const res = await callWorker('dashboard.contextItem', {
      sessionId: reqSession,
      turnId: reqTurn,
      itemId,
      offset,
      byteOffset,
    });
    if (
      seq !== state.drawerReqSeq ||
      !d.open ||
      state.selectedSessionId !== reqSession ||
      state.selectedTurnId !== reqTurn ||
      d.itemId !== itemId
    ) {
      return;
    }
    if (res?.error || !res?.detail) {
      d.error = res?.error || 'item_not_found';
    } else if (append && d.detail) {
      const mergedEntries = [...d.detail.entries];
      for (const incoming of res.detail.entries) {
        const last = mergedEntries[mergedEntries.length - 1];
        if (last && last.index === incoming.index && incoming.byteStart > 0) {
          mergedEntries[mergedEntries.length - 1] = {
            ...last,
            content: `${last.content}${incoming.content}`,
            byteEnd: incoming.byteEnd,
            truncated: incoming.byteEnd < incoming.totalBytes,
          };
        } else {
          mergedEntries.push(incoming);
        }
      }
      d.detail = {
        ...res.detail,
        entries: mergedEntries,
      };
    } else {
      d.detail = res.detail;
      // Default-expand first 6 entries so huge tool groups stay responsive
      if (d.detail.entries.length > 6) {
        for (let i = 6; i < d.detail.entries.length; i++) {
          d.collapsed.add(d.detail.entries[i].index);
        }
      }
    }
  } catch (err) {
    if (
      seq !== state.drawerReqSeq ||
      !d.open ||
      state.selectedSessionId !== reqSession ||
      state.selectedTurnId !== reqTurn ||
      d.itemId !== itemId
    ) {
      return;
    }
    d.error = `${err?.code ?? 'error'}: ${err?.message ?? err}`;
  } finally {
    if (
      seq === state.drawerReqSeq &&
      d.open &&
      state.selectedSessionId === reqSession &&
      state.selectedTurnId === reqTurn &&
      d.itemId === itemId
    ) {
      d.loading = false;
      render();
    }
  }
}

function closeDrawer() {
  state.drawerReqSeq += 1;
  state.drawer.open = false;
  state.drawer.detail = null;
  state.drawer.error = null;
  render();
}

function schedulePoll() {
  clearTimeout(state.pollTimer);
  const sec = Math.max(2, Math.min(30, Number(state.snapshot?.settings?.pollIntervalSeconds) || 4));
  state.pollTimer = setTimeout(() => {
    void loadSnapshot({ preserveTurn: true, refreshContext: Boolean(state.snapshot?.session?.running) });
  }, sec * 1000);
}

function renderTopbar(t) {
  const snap = state.snapshot;
  const sessions = snap?.sessions || [];
  const wsSessions = sessions.filter((s) => s.matchesWorkspace);
  const otherSessions = sessions.filter((s) => !s.matchesWorkspace);

  const renderOpt = (s) => {
    const sel = s.id === state.selectedSessionId ? 'selected' : '';
    const livePrefix = s.running ? '● ' : '';
    const costPart = Number.isFinite(s.cost) && s.cost > 0 ? ` (${fmtCost(s.cost)})` : '';
    const label = `${livePrefix}[${agentDisplayName(s.agent)}] ${s.title}${costPart}`;
    return `<option value="${esc(s.id)}" ${sel}>${esc(label)}</option>`;
  };

  let optionsHtml = '';
  if (wsSessions.length > 0) {
    optionsHtml += `<optgroup label="${esc(t.workspaceGroup)}">${wsSessions.map(renderOpt).join('')}</optgroup>`;
  }
  if (otherSessions.length > 0) {
    optionsHtml += `<optgroup label="${esc(t.otherGroup)}">${otherSessions.map(renderOpt).join('')}</optgroup>`;
  }
  if (!optionsHtml) {
    optionsHtml = `<option value="">${esc(t.noSession)}</option>`;
  }

  const predActive = typeof state.includePredictions === 'boolean'
    ? state.includePredictions
    : snap?.settings?.includePredictions !== false;
  const isLive = Boolean(snap?.session?.running);
  const themePref = currentThemePref();
  const themeIcon = themePref === 'light' ? ICON_THEME_LIGHT : themePref === 'dark' ? ICON_THEME_DARK : ICON_THEME_AUTO;
  const themeLabel = themePref === 'light' ? t.themeLight : themePref === 'dark' ? t.themeDark : t.themeAuto;

  return `
    <header class="topbar">
      <select id="session-select" class="session-select" aria-label="Session">${optionsHtml}</select>
      ${isLive ? `<span class="chip-live">${esc(t.live)}</span>` : ''}
      <button type="button" id="btn-pred" class="pill-btn ${predActive ? 'active' : ''}">${esc(predActive ? t.includePredictions : t.chatOnly)}</button>
      <button type="button" id="btn-refresh" class="pill-btn">${esc(t.refresh)}</button>
      <button type="button" id="btn-export" class="pill-btn">${esc(t.exportJson)}</button>
      <button type="button" id="btn-theme" class="pill-btn icon-btn" title="${esc(themeLabel)}" aria-label="${esc(themeLabel)}">${themeIcon}</button>
      <button type="button" id="btn-lang" class="pill-btn">${esc(t.langSwitch)}</button>
    </header>
  `;
}

function renderKpis(t, lang) {
  const k = state.snapshot?.kpis;
  if (!k) return '';
  const hasTraffic = (k.upBytes || 0) > 0 || (k.downBytes || 0) > 0;
  const avgCost = k.costUsd !== null && k.requests > 0 ? k.costUsd / k.requests : null;
  const costNote =
    k.costSource === 'claude-cost-state'
      ? t.kpiCostClaudeState
      : k.costSource === 'ledger'
        ? t.kpiCostLedger
        : k.costSource === 'mixed'
          ? t.kpiCostMixed
          : k.costSource === 'unknown'
            ? t.kpiCostUnknown
            : t.kpiCostCatalog;
  const hitPct = fmtPct(k.cacheHitRate, 2);

  return `
    <section class="kpi-strip">
      <div class="kpi-cell">
        <span class="kpi-label">${esc(t.kpiToken)}</span>
        <span class="kpi-val">${fmtTokens(k.totalTokens)}</span>
        <span class="kpi-sub">${esc(t.kpiTokenSub(fmtTokens(k.inputTokens), fmtTokens(k.outputTokens), fmtTokens(k.cacheReadTokens), k.cacheWriteTokens > 0 ? fmtTokens(k.cacheWriteTokens) : ''))}</span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">${esc(t.kpiRequests)}</span>
        <span class="kpi-val">${fmtCount(k.requests)}</span>
        <span class="kpi-sub">
          <span class="${k.errors > 0 ? 'err-text' : ''}">${esc(t.kpiErrors(k.errors))}</span> · ${esc(t.kpiSuccessRate(fmtPct(k.successRate, 1)))}
          ${k.predictions > 0 ? `<br/>${esc(t.kpiPredictions(k.predictions))}` : ''}
          ${k.swapped > 0 ? ` · ${esc(t.kpiSwapped(k.swapped))}` : ''}
          ${hasTraffic ? `<br/>↑ ${fmtBytes(k.upBytes)} · ↓ ${fmtBytes(k.downBytes)}` : ''}
        </span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">${esc(t.kpiCost)}</span>
        <span class="kpi-val cost">${fmtCost(k.costUsd)}</span>
        <span class="kpi-sub">
          ${esc(costNote)}
          ${k.unpricedCount > 0 ? ` · <span class="warn-text">${esc(t.kpiUnpriced(k.unpricedCount))}</span>` : ''}
          ${avgCost !== null ? `<br/>${esc(t.kpiAvgPerTurn(fmtCost(avgCost)))}` : ''}
        </span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">${esc(t.kpiCacheHit)}</span>
        <span class="kpi-val">${hitPct}</span>
        <div class="meter"><div class="meter-fill" style="width:${Math.min(100, (k.cacheHitRate || 0) * 100).toFixed(1)}%"></div></div>
        <span class="kpi-sub">${esc(t.kpiCacheSub(fmtTokens(k.cacheReadTokens), fmtTokens(k.inputTokens)))}</span>
      </div>
      <div class="kpi-cell">
        <span class="kpi-label">${esc(t.kpiTps)}</span>
        <span class="kpi-val">${k.avgTps ? `${Math.round(k.avgTps)} ` : '—'}<span class="unit">${k.avgTps ? esc(t.tpsUnit) : ''}</span></span>
        <span class="kpi-sub">${esc(t.kpiTimed(k.timedCount))}${k.avgTtftMs ? `<br/>${esc(t.kpiAvgTtft(fmtDuration(k.avgTtftMs, lang)))}` : ''}</span>
      </div>
    </section>
  `;
}

function renderErrorsBanner(t) {
  const errors = state.snapshot?.errors || [];
  if (!errors.length) return '';
  const shown = state.showAllErrors ? errors : errors.slice(0, 4);
  return `
    <section class="card error-card">
      <div class="card-head">
        <h3 class="card-title" style="color:var(--red);">${esc(t.errorBannerTitle)} (${errors.length})</h3>
        ${errors.length > 4 ? `<button type="button" id="btn-toggle-errors" class="ghost-btn">${esc(state.showAllErrors ? t.showLess : t.showMore)}</button>` : ''}
      </div>
      <div class="error-list">
        ${shown
          .map(
            (e) => `<button type="button" class="error-row" data-jump-turn="${esc(e.turnId)}">
              <strong>#${e.turnNumber} · ${fmtClock(e.timestampMs)}</strong> · ${esc(e.model)} · ${esc(e.account)}${e.status ? ` · HTTP ${esc(e.status)}` : ''}
              <div class="muted">${esc(e.message)}</div>
            </button>`
          )
          .join('')}
      </div>
    </section>
  `;
}

function renderModelTable(t, lang) {
  const models = state.snapshot?.models || [];
  if (!models.length) return '';
  return `
    <section class="card">
      <div class="card-head" style="margin-bottom:${state.showModelTable ? '8px' : '0'};">
        <h3 class="card-title">${esc(t.modelTableTitle)} (${models.length})</h3>
        <button type="button" id="btn-toggle-models" class="ghost-btn">${esc(state.showModelTable ? t.showLess : t.showMore)}</button>
      </div>
      ${state.showModelTable
        ? `<div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>${esc(t.colModel)}</th>
                  <th class="col-hide-narrow">${esc(t.colAccount)}</th>
                  <th class="num">${esc(t.colSpeed)}</th>
                  <th class="num col-hide-narrow">${esc(t.colTtft)}</th>
                  <th class="num col-hide-narrow">${esc(t.colDuration)}</th>
                  <th class="num col-hide-narrow">${esc(t.colCache)}</th>
                  <th class="num">${esc(t.colRequests)}</th>
                  <th class="num">${esc(t.colCost)}</th>
                </tr>
              </thead>
              <tbody>
                ${models
                  .map(
                    (m) => `<tr>
                      <td class="model-name">
                        <span class="model-cell-title" title="${esc(m.model)}">${esc(m.model)}</span>
                        <span class="model-narrow-sub" title="${esc(m.account)}">${esc(m.account)} · ${fmtPct(m.cacheHitRate, 1)}${m.avgTtftMs ? ` · ${fmtDuration(m.avgTtftMs, lang)}` : ''}</span>
                      </td>
                      <td class="col-hide-narrow">${esc(m.account)}</td>
                      <td class="num">${fmtTps(m.avgTps, lang)}</td>
                      <td class="num col-hide-narrow">${fmtDuration(m.avgTtftMs, lang)}</td>
                      <td class="num col-hide-narrow">${fmtDuration(m.avgDurationMs, lang)}</td>
                      <td class="num col-hide-narrow">${fmtPct(m.cacheHitRate, 1)}</td>
                      <td class="num">${m.requests}${m.errors > 0 ? ` / <span class="err-count">${m.errors}</span>` : ''}</td>
                      <td class="num cost-cell">${fmtCost(m.costUsd)}${m.unpriced > 0 ? ` <span class="unpriced-tag">${esc(t.kpiUnpriced(m.unpriced))}</span>` : ''}</td>
                    </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>`
        : ''}
    </section>
  `;
}

function renderTurnList(t, lang) {
  const allTurns = state.snapshot?.turns || [];
  const q = state.turnSearch.trim().toLowerCase();
  let list = allTurns.filter((turn) => {
    if (state.turnFilter === 'chat' && turn.isPrediction) return false;
    if (state.turnFilter === 'errors' && !turn.error) return false;
    if (q) {
      const hay = `${turn.model} ${turn.servedModel} ${turn.account} ${turn.promptPreview} ${turn.errorMessage || ''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  if (state.turnSort === 'newest') list = [...list].reverse();

  const turnByNumber = new Map(allTurns.map((item) => [item.turnNumber, item]));
  const rowsHtml = list.length
    ? list
        .map((turn) => {
          const isSel = turn.turnId === state.selectedTurnId;
          const metrics = [];
          if (turn.durationMs) metrics.push(fmtDuration(turn.durationMs, lang));
          if (turn.ttftMs) metrics.push(`${t.ttftLabel} ${fmtDuration(turn.ttftMs, lang)}`);
          metrics.push(`${fmtTokens(turn.totalTokens)} tok`);
          metrics.push(`${t.cacheLabel} ${fmtPct(turn.cacheHitRate, 2)}`);
          if (turn.tps) metrics.push(fmtTps(turn.tps, lang));

          const prevChrono = turnByNumber.get(turn.turnNumber - 1) || null;
          const isFirstOfRound = !prevChrono || prevChrono.roundNumber !== turn.roundNumber;
          const previewText = turn.error && turn.errorMessage
            ? turn.errorMessage
            : isFirstOfRound
              ? (turn.promptPreview || turn.replyPreview)
              : (turn.replyPreview || turn.promptPreview);
          const modelLabel = turn.swapped && turn.servedModel && turn.servedModel !== turn.model
            ? `${turn.model} → ${turn.servedModel}`
            : turn.model;

          return `
            <button type="button" class="turn-row ${isSel ? 'selected' : ''}" aria-pressed="${isSel ? 'true' : 'false'}" data-turn-id="${esc(turn.turnId)}">
              <span class="turn-rail">
                <span class="turn-time">${fmtClock(turn.timestampMs)}</span>
                <span class="turn-num">#${turn.turnNumber}</span>
              </span>
              <span class="turn-main">
                <span class="turn-line-1">
                  <span class="turn-model" title="${esc(modelLabel)}">${esc(modelLabel)}</span>
                  ${turn.isPrediction ? `<span class="tag-quiet">${esc(t.badgePrediction)}</span>` : ''}
                  ${turn.swapped ? `<span class="tag-swap">${esc(t.badgeSwapped)}</span>` : ''}
                  ${turn.error ? `<span class="tag-err">${esc(t.badgeError)}</span>` : ''}
                  <span class="turn-acct-inline" title="${esc(turn.account)}">
                    <span class="status-dot ${turn.error ? 'err' : ''}"></span>
                    <span class="turn-acct-name">${esc(turn.account)}</span>
                    ${turn.effort ? `<span class="muted">· ${esc(turn.effort)}</span>` : ''}
                  </span>
                </span>
                <span class="turn-line-2">
                  ${metrics.map((m, idx) => `<span class="turn-metric-nowrap">${esc(m)}${idx < metrics.length - 1 ? ' ·' : ''}</span>`).join('')}
                  <span class="cost-metric">${fmtCost(turn.costUsd)}</span>
                </span>
                ${previewText ? `<span class="turn-preview${turn.error && turn.errorMessage ? ' err' : ''}">${esc(previewText)}</span>` : ''}
              </span>
            </button>
          `;
        })
        .join('')
    : `<div class="empty-state">${esc(t.noTurnsMatch)}</div>`;

  return `
    <section class="card">
      <div class="card-head">
        <h3 class="card-title">${esc(t.turnsTitle)} (${list.length}/${allTurns.length})</h3>
        <button type="button" id="btn-sort-turns" class="ghost-btn">${esc(state.turnSort === 'newest' ? t.sortNewest : t.sortOldest)}</button>
      </div>
      <div class="turn-controls">
        <input id="turn-search" class="turn-search" type="search" value="${esc(state.turnSearch)}" placeholder="${esc(t.turnsSearchPlaceholder)}" />
        <div class="segs" role="tablist">
          <button type="button" class="seg-opt ${state.turnFilter === 'all' ? 'active' : ''}" data-turn-filter="all">${esc(t.filterAll)}</button>
          <button type="button" class="seg-opt ${state.turnFilter === 'chat' ? 'active' : ''}" data-turn-filter="chat">${esc(t.filterChat)}</button>
          <button type="button" class="seg-opt ${state.turnFilter === 'errors' ? 'active' : ''}" data-turn-filter="errors">${esc(t.filterErrors)}</button>
        </div>
      </div>
      <div class="turn-list">${rowsHtml}</div>
    </section>
  `;
}

function renderRoutingCard(t, lang) {
  const tc = state.turnContext;
  if (!tc) return '';
  const r = tc.routing || {};
  const agentName = agentDisplayName(state.snapshot?.session?.agent || '');
  const dur = r.durationMs ? fmtDuration(r.durationMs, lang) : '';
  const ttft = r.ttftMs ? fmtDuration(r.ttftMs, lang) : '';
  const tps = tc.tps ? fmtTps(tc.tps, lang) : '';
  const tok = fmtTokens(tc.context?.usedTokens || 0);
  const cachePct = fmtPct(tc.context?.promptCache?.hitRate || 0, 2);

  let timingHtml = `<div class="rt-time-note">${esc(r.ttftMs > 0 ? t.timingIncomplete(fmtDuration(r.ttftMs, lang)) : t.timingNoBreakdown)}</div>`;
  if (r.ttftMs && r.durationMs && r.durationMs > 0) {
    const total = Math.max(r.durationMs, r.ttftMs);
    const decode = Math.max(0, r.decodeMs || total - r.ttftMs);
    const firstReasoning = r.firstReasoningMs > 0 && r.firstReasoningMs <= r.ttftMs ? r.firstReasoningMs : 0;
    const preText = Math.max(0, r.ttftMs - firstReasoning);
    const reasoningPct = (firstReasoning / total) * 100;
    const preTextPct = (preText / total) * 100;
    const decodePct = Math.max(0, 100 - reasoningPct - preTextPct);
    timingHtml = `
      <div class="rt-time">
        <div class="rt-time-head">
          <span class="rt-time-title">${esc(t.timingTitle)}</span>
        </div>
        <div class="rt-time-bar">
          ${firstReasoning > 0 ? `<span class="rt-time-seg reasoning" style="width:${reasoningPct.toFixed(1)}%"></span>` : ''}
          <span class="rt-time-seg ttft" style="width:${preTextPct.toFixed(1)}%"></span>
          <span class="rt-time-seg decode" style="width:${decodePct.toFixed(1)}%"></span>
        </div>
        <ul class="rt-time-legend">
          ${firstReasoning > 0 ? `<li class="reasoning">${esc(t.timingFirstReasoning)} ${fmtDuration(firstReasoning, lang)}</li>` : ''}
          <li class="ttft">${esc(firstReasoning > 0 ? t.timingFirstText : t.timingTtft)} ${fmtDuration(firstReasoning > 0 ? preText : r.ttftMs, lang)}</li>
          <li class="decode">${esc(t.timingDecode)} ${fmtDuration(decode, lang)}</li>
          <li class="total">${esc(t.timingTotal)} ${fmtDuration(total, lang)}</li>
        </ul>
      </div>
    `;
  }

  return `
    <section class="card">
      <div class="card-head">
        <h3 class="card-title">${esc(t.routingTitle(fmtDateTime(tc.timestampMs), tc.turnNumber))}</h3>
        ${tc.error ? `<span class="tag-err">${esc(t.badgeError)}${tc.errorStatus ? ` ${esc(tc.errorStatus)}` : ''}</span>` : ''}
      </div>
      <ul class="rt-steps">
        <li class="flow">${esc(t.routeFlow(agentName, tc.model, tc.provider || 'unknown'))}</li>
        ${tc.isPrediction ? `<li class="aside">${esc(t.routePredictionNote)}</li>` : ''}
        <li class="${tc.swapped ? 'swap' : 'account'}">${esc(t.routeAccountLine(tc.account, tc.servedModel, tc.swapped, tc.model))}</li>
        <li class="${tc.error ? 'bad' : 'ok'}">${esc(t.routeSummaryLine(tc.effort, dur, tok, ttft, tps, cachePct))}</li>
        ${tc.errorMessage ? `<li class="bad">${esc(tc.errorMessage)}</li>` : ''}
      </ul>
      ${timingHtml}
    </section>
  `;
}

function renderContentNameHtml(itemLabel, category) {
  if ((category === 'files' || category === 'memory') && itemLabel.includes('/')) {
    const at = itemLabel.lastIndexOf('/');
    const base = itemLabel.slice(at + 1);
    const dir = itemLabel.slice(0, at + 1);
    if (base) {
      return `<span class="content-name" title="${esc(itemLabel)}"><b>${esc(base)}</b><small>${esc(dir)}</small></span>`;
    }
  }
  return `<span class="content-name" title="${esc(itemLabel)}"><b>${esc(itemLabel)}</b></span>`;
}

function renderContextCard(t) {
  const tc = state.turnContext;
  if (state.turnContextError) {
    return `<section class="card ctx-card"><div class="empty-state">${esc(state.turnContextError)}</div></section>`;
  }
  if (!tc?.context) return '';
  const ctx = tc.context;
  const cache = ctx.promptCache || {};
  const healthLabel = t.health[ctx.health] || ctx.health;

  const legendHtml = ctx.categories
    .filter((c) => c.tokens > 0)
    .map(
      (c) => `<span class="legend-item k-${esc(c.id)}"><span class="swatch"></span><span>${esc(t.categories[c.id] || c.id)}</span><span class="legend-val">${fmtTokens(c.tokens)}</span></span>`
    )
    .join('') +
    (ctx.remainingTokens > 0
      ? `<span class="legend-item k-remaining"><span class="swatch free"></span><span>${esc(t.remainingLabel)}</span><span class="legend-val">${fmtTokens(ctx.remainingTokens)}</span></span>`
      : '');

  const tabsHtml = ['all', 'system', 'tools', 'skills', 'memory', 'files', 'tool_results', 'conversation']
    .map((cat) => {
      const label = cat === 'all' ? t.filterAll : t.categories[cat] || cat;
      return `<button type="button" class="seg-opt ${state.contentCategory === cat ? 'active' : ''}" data-cat-tab="${esc(cat)}">${esc(label)}</button>`;
    })
    .join('');

  const filteredItems =
    state.contentCategory === 'all'
      ? ctx.items
      : ctx.items.filter((it) => it.category === state.contentCategory);
  const maxItemTokens = Math.max(1, ...filteredItems.map((it) => it.tokens || 0));
  const shownItems = state.showAllContents ? filteredItems : filteredItems.slice(0, 8);

  const contentsHtml = shownItems.length
    ? shownItems
        .map((it) => {
          const catClass = `k-${esc(it.category || 'tool_results')}`;
          const barW = Math.max(3, ((it.tokens || 0) / maxItemTokens) * 100);
          const itemLabel = displayItemLabel(it, t, { includeCount: false });
          const showCount = it.category !== 'conversation' && it.count > 1;
          return `
            <button type="button" class="content-row ${catClass}" data-item-id="${esc(it.itemId)}">
              <span class="swatch"></span>
              ${renderContentNameHtml(itemLabel, it.category)}
              <span class="content-count">${showCount ? `×${it.count}` : ''}</span>
              <span class="content-badge">${esc(t.badges[it.badge] || it.badge)}</span>
              <span class="mini-bar-track"><span class="mini-bar-fill" style="width:${barW.toFixed(1)}%;"></span></span>
              <span class="content-tokens">${fmtTokens(it.tokens)}</span>
            </button>
          `;
        })
        .join('')
    : `<div class="empty-state">${esc(t.contentsEmpty)}</div>`;

  return `
    <section class="card ctx-card">
      <div class="card-head">
        <h3 class="card-title">${esc(t.contextTitle)}</h3>
        <div class="ctx-route-wrap">
          <span class="ctx-route-text">${esc(agentDisplayName(state.snapshot?.session?.agent || ''))} › ${esc(tc.servedModel || tc.model)}</span>
          <span class="ctx-state ${ctx.estimated ? '' : 'counted'}"><i></i>${esc(ctx.estimated ? t.estimatedTag : t.countedTag)}</span>
        </div>
      </div>

      <div class="ctx-top">
        <div class="ctx-stat">
          <div class="ctx-k">
            <span>${esc(t.usedContext)}</span>
            <span class="ctx-health ${esc(ctx.health)}">${esc(healthLabel)}</span>
          </div>
          <div class="ctx-big"><b>${fmtTokens(ctx.usedTokens)}</b><span>/ ${fmtTokens(ctx.maxTokens)} token</span></div>
          <div class="ctx-sub">${esc(t.usedSub(fmtPct(ctx.usedRatio, 0), fmtTokens(ctx.remainingTokens)))}</div>
        </div>
        <div class="ctx-stat">
          <div class="ctx-k"><span>${esc(t.promptCache)}</span></div>
          <div class="ctx-big"><b>${fmtPct(cache.hitRate, 2)}</b><span>${esc(t.hitSuffix)}</span></div>
          <div class="meter"><div class="meter-fill" style="width:${Math.min(100, (cache.hitRate || 0) * 100).toFixed(1)}%"></div></div>
          <div class="ctx-sub">${esc(t.cacheSub(fmtTokens(cache.cacheReadTokens), fmtTokens(cache.newInputTokens)))}</div>
        </div>
      </div>

      ${renderTreemapHtml({ context: ctx, t, viewMode: state.contextView, showRemaining: state.showRemainingInTreemap })}

      <div class="legend-row">
        <div class="legend-items">${legendHtml}</div>
        <div class="legend-actions">
          ${ctx.remainingTokens > 0
            ? `<button type="button" id="btn-toggle-remaining" class="pill-btn ${state.showRemainingInTreemap ? 'active' : ''}">${esc(state.showRemainingInTreemap ? t.showFreeSpace : t.usedOnly)}</button>`
            : ''}
          <div class="ctx-look" role="group" aria-label="${esc(t.contextTitle)}">
            <button type="button" data-ctx-view="treemap" class="ctx-look-b ${state.contextView === 'treemap' ? 'active' : ''}" title="${esc(t.viewTreemap)}" aria-label="${esc(t.viewTreemap)}">${ICON_TREEMAP}</button>
            <button type="button" data-ctx-view="grid" class="ctx-look-b ${state.contextView === 'grid' ? 'active' : ''}" title="${esc(t.viewGrid)}" aria-label="${esc(t.viewGrid)}">${ICON_GRID}</button>
          </div>
        </div>
      </div>

      <div class="ctx-contents">
        <div class="ctx-contents-head">
          <h4 class="card-title" style="font-size:12px;">${esc(t.contentsTitle)}</h4>
          <div class="segs" role="tablist">${tabsHtml}</div>
        </div>
        <div class="contents-list">${contentsHtml}</div>
        ${ctx.itemsTruncated > 0 ? `<div class="notice-line" style="margin-top:6px;">${esc(t.noticeItemsTruncated(ctx.itemsTruncated))}</div>` : ''}
        <div class="contents-foot">
          ${filteredItems.length > 8
            ? `<button type="button" id="btn-toggle-contents" class="ghost-btn">${esc(state.showAllContents ? t.showTopItems : t.showAllItems(filteredItems.length))}</button>`
            : '<span></span>'}
          <span class="muted" style="font-size:11px;">${esc(t.roundsLabel(ctx.roundCount || 0))}</span>
        </div>
      </div>
    </section>
  `;
}

function renderDrawer(t) {
  const d = state.drawer;
  if (!d.open) return '';

  let bodyHtml = '';
  if (d.loading && !d.detail) {
    bodyHtml = `<div class="empty-state">${esc(t.drawerLoading)}</div>`;
  } else if (d.error) {
    bodyHtml = `<div class="notice-err">${esc(d.error)}</div>`;
  } else if (d.detail) {
    const q = d.search.trim().toLowerCase();
    const entries = q
      ? d.detail.entries.filter(
          (e) =>
            String(e.content || '').toLowerCase().includes(q) ||
            String(e.title || '').toLowerCase().includes(q) ||
            String(e.meta || '').toLowerCase().includes(q)
        )
      : d.detail.entries;

    bodyHtml = entries.length
      ? entries
          .map((e) => {
            const isCollapsed = d.collapsed.has(e.index) && !q;
            return `
              <div class="entry-card">
                <div class="entry-head" data-toggle-entry="${e.index}">
                  <span>
                    <strong>#${e.index}</strong> · ${esc(e.roleOrTool || e.title)}
                    ${e.meta ? `<span class="muted"> · ${esc(e.meta)}</span>` : ''}
                    ${e.error ? `<span class="tag-err">${esc(t.badgeError)}</span>` : ''}
                  </span>
                  <span class="muted">${e.timestampMs ? `${fmtClock(e.timestampMs)} · ` : ''}${fmtTokens(e.tokens)} tok ${isCollapsed ? '▸' : '▾'}</span>
                </div>
                ${isCollapsed ? '' : `<pre class="entry-pre">${esc(e.content)}</pre>`}
                ${!isCollapsed && e.truncated ? `<div class="muted" style="padding:4px 10px 8px;font-size:11px;">${esc(t.drawerTruncated)}</div>` : ''}
              </div>
            `;
          })
          .join('')
      : `<div class="empty-state">${esc(t.drawerNoMatch)}</div>`;

    if (d.detail.hasMore) {
      const last = d.detail.entries[d.detail.entries.length - 1];
      const moreLabel =
        last && last.truncated && last.totalBytes
          ? t.drawerLoadMoreChunk(d.detail.entries.length, d.detail.totalEntries, fmtBytes(last.byteEnd || 0), fmtBytes(last.totalBytes))
          : t.drawerLoadMore(d.detail.entries.length, d.detail.totalEntries);
      bodyHtml += `<button type="button" id="btn-drawer-more" class="pill-btn" style="align-self:center;padding:0 14px;height:28px;" ${d.loading ? 'disabled' : ''}>${esc(moreLabel)}</button>`;
    }
  }

  const copyLabel = d.copied ? t.drawerCopied : d.detail?.hasMore ? t.drawerCopyLoaded : t.drawerCopy;
  const headerTitle = d.detail ? displayItemLabel(d.detail, t, { includeCount: true }) : d.itemId || '';
  return `
    <div id="drawer-backdrop" class="drawer-backdrop" role="dialog" aria-modal="true">
      <div class="drawer-panel">
        <div class="drawer-head">
          <div style="min-width:0;">
            <div style="font-weight:600;font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(headerTitle)}</div>
            ${d.detail ? `<div class="muted" style="font-size:11px;">${esc(t.categories[d.detail.category] || d.detail.category)} · ${esc(t.drawerEntries(d.detail.totalEntries))} · ${fmtTokens(d.detail.tokens)} tok</div>` : ''}
          </div>
          <button type="button" id="btn-drawer-close" class="pill-btn">${esc(t.drawerClose)}</button>
        </div>
        <div class="drawer-toolbar">
          <input id="drawer-search" class="turn-search" type="search" value="${esc(d.search)}" placeholder="${esc(t.drawerSearchPlaceholder)}" />
          <button type="button" id="btn-drawer-copy" class="pill-btn">${esc(copyLabel)}</button>
        </div>
        <div class="drawer-body">${bodyHtml}</div>
      </div>
    </div>
  `;
}

function render() {
  applyTheme();
  const t = tr();
  const lang = currentLang();
  document.documentElement.lang = lang;

  // Preserve input focus & cursor position across redraws
  const activeId = document.activeElement?.id;
  const selStart = typeof document.activeElement?.selectionStart === 'number' ? document.activeElement.selectionStart : null;

  let mainHtml = '';
  if (state.error) {
    mainHtml += `<div class="notice-err">${esc(state.error)}</div>`;
  }
  if (!state.snapshot) {
    mainHtml += `<div class="empty-state">${esc(t.loading)}</div>`;
  } else if (!state.snapshot.session) {
    mainHtml += `<div class="empty-state"><h3>${esc(t.noSession)}</h3><p>${esc(t.noSessionHint)}</p></div>`;
  } else {
    const notices = [];
    if (state.snapshot.transcriptTruncated) notices.push(t.noticeTruncatedTranscript);
    if (state.snapshot.usageLogTruncated) notices.push(t.noticeTruncatedUsageLog);
    if (state.snapshot.turnsDropped > 0) notices.push(t.noticeTurnsDropped(state.snapshot.turnsDropped));
    const noticesHtml = notices.length
      ? notices.map((n) => `<div class="notice-line">${esc(n)}</div>`).join('')
      : '';
    mainHtml += `
      <div class="content-wrap">
        ${noticesHtml}
        ${renderKpis(t, lang)}
        ${renderErrorsBanner(t)}
        ${renderModelTable(t, lang)}
        <div class="main-grid">
          ${renderTurnList(t, lang)}
          <div class="detail-col">
            ${renderRoutingCard(t, lang)}
            ${renderContextCard(t)}
          </div>
        </div>
      </div>
    `;
  }

  appEl.innerHTML = renderTopbar(t) + mainHtml + renderDrawer(t);
  bindEvents();

  if (activeId) {
    const el = document.getElementById(activeId);
    if (el) {
      el.focus();
      if (selStart !== null && typeof el.setSelectionRange === 'function') {
        try { el.setSelectionRange(selStart, selStart); } catch { /* ignore */ }
      }
    }
  }
}

function bindEvents() {
  document.getElementById('session-select')?.addEventListener('change', (e) => {
    invalidateSelectionRequests({ close: true });
    state.selectedSessionId = e.target.value || null;
    state.selectedTurnId = null;
    state.turnContext = null;
    state.contentCategory = 'all';
    state.showAllContents = false;
    void loadSnapshot({ preserveTurn: false, refreshContext: true });
  });

  document.getElementById('btn-pred')?.addEventListener('click', () => {
    const cur = typeof state.includePredictions === 'boolean'
      ? state.includePredictions
      : state.snapshot?.settings?.includePredictions !== false;
    state.includePredictions = !cur;
    void loadSnapshot({ preserveTurn: true, refreshContext: true });
  });

  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    void loadSnapshot({ preserveTurn: true, refreshContext: true });
  });

  document.getElementById('btn-theme')?.addEventListener('click', () => {
    const cur = currentThemePref();
    state.themeOverride = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
    render();
  });

  document.getElementById('btn-lang')?.addEventListener('click', () => {
    state.langOverride = currentLang() === 'zh-CN' ? 'en' : 'zh-CN';
    render();
  });

  document.getElementById('btn-export')?.addEventListener('click', async () => {
    if (!state.snapshot) return;
    const payload = JSON.stringify({ snapshot: state.snapshot, turnContext: state.turnContext }, null, 2);
    const name = `session-${(state.selectedSessionId || 'export').slice(0, 12)}.json`;
    if (api?.files?.saveAs) {
      await api.files.saveAs({ suggestedName: name, mimeType: 'application/json', data: payload });
    } else {
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = name;
      a.click();
      URL.revokeObjectURL(url);
    }
  });

  document.getElementById('btn-toggle-errors')?.addEventListener('click', () => {
    state.showAllErrors = !state.showAllErrors;
    render();
  });

  document.getElementById('btn-toggle-models')?.addEventListener('click', () => {
    state.showModelTable = !state.showModelTable;
    render();
  });

  document.getElementById('btn-sort-turns')?.addEventListener('click', () => {
    state.turnSort = state.turnSort === 'newest' ? 'oldest' : 'newest';
    render();
  });

  document.getElementById('turn-search')?.addEventListener('input', (e) => {
    state.turnSearch = e.target.value;
    render();
  });

  appEl.querySelectorAll('[data-turn-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.turnFilter = btn.getAttribute('data-turn-filter');
      render();
    });
  });

  appEl.querySelectorAll('[data-turn-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const turnId = btn.getAttribute('data-turn-id');
      invalidateSelectionRequests({ close: true });
      state.selectedTurnId = turnId;
      state.contentCategory = 'all';
      state.showAllContents = false;
      render();
      void loadTurnContext(state.selectedSessionId, turnId);
    });
  });

  appEl.querySelectorAll('[data-jump-turn]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const turnId = btn.getAttribute('data-jump-turn');
      invalidateSelectionRequests({ close: true });
      state.selectedTurnId = turnId;
      render();
      void loadTurnContext(state.selectedSessionId, turnId);
    });
  });

  appEl.querySelectorAll('[data-ctx-view]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.contextView = btn.getAttribute('data-ctx-view');
      render();
    });
  });

  document.getElementById('btn-toggle-remaining')?.addEventListener('click', () => {
    state.showRemainingInTreemap = !state.showRemainingInTreemap;
    render();
  });

  appEl.querySelectorAll('[data-cat-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.contentCategory = btn.getAttribute('data-cat-tab');
      state.showAllContents = false;
      render();
    });
  });

  document.getElementById('btn-toggle-contents')?.addEventListener('click', () => {
    state.showAllContents = !state.showAllContents;
    render();
  });

  appEl.querySelectorAll('[data-item-id]').forEach((el) => {
    el.addEventListener('click', () => {
      const itemId = el.getAttribute('data-item-id');
      void openContextItem(itemId);
    });
  });

  appEl.querySelectorAll('[data-filter-cat]').forEach((el) => {
    el.addEventListener('click', () => {
      state.contentCategory = el.getAttribute('data-filter-cat');
      state.showAllContents = true;
      render();
    });
  });

  // Drawer events
  document.getElementById('btn-drawer-close')?.addEventListener('click', closeDrawer);
  document.getElementById('drawer-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'drawer-backdrop') closeDrawer();
  });
  document.getElementById('drawer-search')?.addEventListener('input', (e) => {
    state.drawer.search = e.target.value;
    render();
  });
  document.getElementById('btn-drawer-copy')?.addEventListener('click', async () => {
    const detail = state.drawer.detail;
    if (!detail) return;
    const text = detail.entries.map((e) => `--- #${e.index} ${e.roleOrTool || e.title} ---\n${e.content}`).join('\n\n');
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    state.drawer.copied = true;
    render();
    setTimeout(() => {
      state.drawer.copied = false;
      if (state.drawer.open) render();
    }, 1500);
  });
  document.getElementById('btn-drawer-more')?.addEventListener('click', () => {
    void openContextItem(state.drawer.itemId, { append: true });
  });
  appEl.querySelectorAll('[data-toggle-entry]').forEach((head) => {
    head.addEventListener('click', () => {
      const idx = Number(head.getAttribute('data-toggle-entry'));
      if (state.drawer.collapsed.has(idx)) state.drawer.collapsed.delete(idx);
      else state.drawer.collapsed.add(idx);
      render();
    });
  });
}

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.drawer.open) closeDrawer();
});

// Wire Orca events and custom editor document handshake
if (api?.on) {
  api.on('theme', () => render());
  api.on('workspace.changed', () => {
    invalidateSelectionRequests({ close: true });
    state.selectedSessionId = null;
    state.selectedTurnId = null;
    void loadSnapshot({ preserveTurn: false, refreshContext: true });
  });
}
if (api?.plugin?.on) {
  api.plugin.on('dashboard.changed', () => {
    void loadSnapshot({ preserveTurn: true, refreshContext: true });
  });
}
if (api?.document?.get) {
  // Custom editor handshake required so Orca marks the isolated editor settled.
  void api.document.get().catch(() => {});
  api.document.onDidChange?.(() => {
    void loadSnapshot({ preserveTurn: true, refreshContext: true });
  });
}

render();
void loadSnapshot({ preserveTurn: false, refreshContext: true });
