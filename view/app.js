// Controller for both right-sidebar panel (index.html) and full-tab editor (editor.html).
// Zero external dependencies; every untrusted string is rendered strictly via esc().
import {
  DRAWER_BATCH_SIZE,
  computeEntrySlice,
  filterDrawerEntries,
  highlightEscapedHtml,
  summarizeEntryFirstLine,
} from './drawer-helpers.js';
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
import {
  LOADING_STAGE_DELAYS_MS,
  renderDrawerLoaderHtml,
  renderInitialLoaderHtml,
  resolveLoadingStageText,
} from './loader.js';
import { displayItemLabel, renderTreemapHtml, sortContextItemsForTab } from './treemap.js';

const api = window.orca;
const appEl = document.getElementById('app');
const drawerRootEl = (() => {
  const existing = document.getElementById('drawer-root');
  if (existing) return existing;
  const el = document.createElement('div');
  el.id = 'drawer-root';
  document.body.appendChild(el);
  return el;
})();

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
const ICON_REFRESH =
  '<svg class="refresh-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.35-3.5M13.2 2.5v2.6h-2.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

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
  refreshing: false,
  switchingSession: false,
  loadingStageIdx: 0,
  loadingStageTimers: [],
  snapshotReqSeq: 0,
  error: null,
  pollTimer: null,
  turnReqSeq: 0,
  drawerReqSeq: 0,
  // Context Item Detail Drawer (isolated inside #drawer-root)
  drawer: {
    open: false,
    loading: false,
    itemId: null,
    detail: null,
    error: null,
    search: '',
    collapsed: new Set(),
    searchCollapsed: new Set(),
    fullExpanded: new Set(),
    renderedCount: 0,
    matchedEntries: [],
    copiedAll: false,
    searchTimer: null,
    observer: null,
    scrollEl: null,
    scrollHandler: null,
    returnFocusEl: null,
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

function unmountDrawer({ restoreFocus = true } = {}) {
  const d = state.drawer;
  if (d.searchTimer) {
    clearTimeout(d.searchTimer);
    d.searchTimer = null;
  }
  if (d.observer) {
    d.observer.disconnect();
    d.observer = null;
  }
  if (d.scrollEl && d.scrollHandler) {
    d.scrollEl.removeEventListener('scroll', d.scrollHandler);
  }
  const returnEl = d.returnFocusEl;
  d.scrollEl = null;
  d.scrollHandler = null;
  d.returnFocusEl = null;
  d.open = false;
  d.loading = false;
  d.detail = null;
  d.error = null;
  d.matchedEntries = [];
  d.renderedCount = 0;
  d.copiedAll = false;
  drawerRootEl.innerHTML = '';
  document.body.classList.remove('drawer-open');
  if (restoreFocus && returnEl && returnEl.isConnected && typeof returnEl.focus === 'function') {
    try { returnEl.focus(); } catch { /* ignore */ }
  }
}

function invalidateSelectionRequests({ close = true } = {}) {
  state.turnReqSeq += 1;
  state.drawerReqSeq += 1;
  if (close) {
    unmountDrawer({ restoreFocus: false });
  }
}

function clearLoadingStageTimers() {
  if (state.loadingStageTimers.length > 0) {
    for (const id of state.loadingStageTimers) clearTimeout(id);
    state.loadingStageTimers = [];
  }
}

function syncLoadingStageTicker() {
  if (state.snapshot || state.error) {
    clearLoadingStageTimers();
    state.loadingStageIdx = 0;
    return;
  }
  if (state.loadingStageTimers.length > 0) return;
  for (let i = 1; i < LOADING_STAGE_DELAYS_MS.length; i++) {
    const stageIdx = i;
    const timer = setTimeout(() => {
      if (state.snapshot || state.error) return;
      state.loadingStageIdx = stageIdx;
      const el = document.getElementById('loader-stage-text');
      if (el) el.textContent = resolveLoadingStageText(tr(), stageIdx);
    }, LOADING_STAGE_DELAYS_MS[stageIdx]);
    state.loadingStageTimers.push(timer);
  }
}

function applyTransientLoadingUi() {
  const bar = document.getElementById('topbar-progress');
  if (bar) bar.classList.toggle('active', state.refreshing);
  const chip = document.getElementById('chip-switching');
  if (chip) chip.hidden = !state.switchingSession;
  const btn = document.getElementById('btn-refresh');
  if (btn) btn.classList.toggle('is-spinning', state.refreshing);
  const wrap = appEl.querySelector('.content-wrap');
  if (wrap) wrap.classList.toggle('is-switching', state.switchingSession);
}

async function loadSnapshot({
  preserveTurn = true,
  refreshContext = false,
  showProgress = false,
  switching = false,
  force = false,
} = {}) {
  if (state.loading && !force) return;
  const seq = ++state.snapshotReqSeq;
  if (force) state.turnReqSeq += 1;
  state.loading = true;
  state.refreshing = Boolean(showProgress);
  state.switchingSession = Boolean(switching);
  if (!state.snapshot) {
    render();
  } else if (showProgress || switching) {
    applyTransientLoadingUi();
  }

  try {
    const input = {};
    if (state.selectedSessionId) input.sessionId = state.selectedSessionId;
    if (typeof state.includePredictions === 'boolean') input.includePredictions = state.includePredictions;
    const snap = await callWorker('dashboard.snapshot', input);
    if (seq !== state.snapshotReqSeq) return;
    state.snapshot = snap;
    state.error = null;
    clearLoadingStageTimers();
    state.loadingStageIdx = 0;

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
        await loadTurnContext(state.selectedSessionId, state.selectedTurnId, { silent: true, snapshotSeq: seq });
        if (seq !== state.snapshotReqSeq) return;
      }
    } else {
      invalidateSelectionRequests({ close: true });
      state.selectedTurnId = null;
      state.turnContext = null;
    }
  } catch (err) {
    if (seq !== state.snapshotReqSeq) return;
    state.error = `${err?.code ?? 'error'}: ${err?.message ?? err}`;
    clearLoadingStageTimers();
    state.loadingStageIdx = 0;
  } finally {
    if (seq === state.snapshotReqSeq) {
      state.loading = false;
      state.refreshing = false;
      state.switchingSession = false;
      if (state.snapshot || state.error) {
        clearLoadingStageTimers();
        state.loadingStageIdx = 0;
      }
      schedulePoll();
      render();
    }
  }
}

async function loadTurnContext(sessionId, turnId, { silent = false, snapshotSeq = null } = {}) {
  if (!sessionId || !turnId) return;
  const seq = ++state.turnReqSeq;
  try {
    const res = await callWorker('dashboard.turnContext', { sessionId, turnId });
    if (
      seq !== state.turnReqSeq ||
      (snapshotSeq !== null && snapshotSeq !== state.snapshotReqSeq) ||
      state.selectedSessionId !== sessionId ||
      state.selectedTurnId !== turnId
    ) {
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
    if (
      seq !== state.turnReqSeq ||
      (snapshotSeq !== null && snapshotSeq !== state.snapshotReqSeq) ||
      state.selectedSessionId !== sessionId ||
      state.selectedTurnId !== turnId
    ) {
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
    if (d.searchTimer) {
      clearTimeout(d.searchTimer);
      d.searchTimer = null;
    }
    d.returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    d.open = true;
    d.loading = true;
    d.itemId = itemId;
    d.detail = null;
    d.error = null;
    d.search = '';
    d.collapsed = new Set();
    d.searchCollapsed = new Set();
    d.fullExpanded = new Set();
    d.renderedCount = 0;
    d.matchedEntries = [];
    d.copiedAll = false;
    mountDrawerShell();
  } else {
    d.loading = true;
    d.error = null;
    updateDrawerFooter();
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
      if (!append) renderDrawerStateMessage();
      else updateDrawerFooter();
    } else if (append && d.detail) {
      d.error = null;
      const mergedEntries = [...d.detail.entries];
      let extendedEntryIndex = null;
      let addedEntries = 0;
      for (const incoming of res.detail.entries) {
        const last = mergedEntries[mergedEntries.length - 1];
        if (last && last.index === incoming.index && incoming.byteStart > 0) {
          mergedEntries[mergedEntries.length - 1] = {
            ...last,
            content: `${last.content}${incoming.content}`,
            byteEnd: incoming.byteEnd,
            truncated: incoming.byteEnd < incoming.totalBytes,
          };
          extendedEntryIndex = last.index;
        } else {
          mergedEntries.push(incoming);
          addedEntries += 1;
        }
      }
      d.detail = {
        ...res.detail,
        entries: mergedEntries,
      };
      d.matchedEntries = filterDrawerEntries(d.detail.entries, d.search);
      updateDrawerHeaderAndToolbar();
      if (extendedEntryIndex !== null) {
        d.fullExpanded.add(extendedEntryIndex);
        d.collapsed.delete(extendedEntryIndex);
        d.searchCollapsed.delete(extendedEntryIndex);
        patchEntryCardByIndex(extendedEntryIndex);
      }
      if (addedEntries > 0) {
        appendNextDrawerBatch();
      }
      updateDrawerFooter();
    } else {
      d.detail = res.detail;
      // Default-expand first 3 entries so large multi-entry tool groups stay scannable and fast.
      if (d.detail.entries.length > 3) {
        for (let i = 3; i < d.detail.entries.length; i++) {
          d.collapsed.add(d.detail.entries[i].index);
        }
      }
      updateDrawerHeaderAndToolbar();
      renderDrawerEntries({ reset: true });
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
    if (!append) renderDrawerStateMessage();
    else updateDrawerFooter();
  } finally {
    if (
      seq === state.drawerReqSeq &&
      d.open &&
      state.selectedSessionId === reqSession &&
      state.selectedTurnId === reqTurn &&
      d.itemId === itemId
    ) {
      d.loading = false;
      updateDrawerFooter();
    }
  }
}

function closeDrawer() {
  state.drawerReqSeq += 1;
  unmountDrawer();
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
    optionsHtml = `<option value="">${esc(!snap && !state.error ? t.loading : t.noSession)}</option>`;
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
      <span id="chip-switching" class="chip-switching"${state.switchingSession ? '' : ' hidden'}>${esc(t.switchingSession)}</span>
      <button type="button" id="btn-pred" class="pill-btn ${predActive ? 'active' : ''}">${esc(predActive ? t.includePredictions : t.chatOnly)}</button>
      <button type="button" id="btn-refresh" class="pill-btn${state.refreshing ? ' is-spinning' : ''}">${ICON_REFRESH}<span>${esc(t.refresh)}</span></button>
      <button type="button" id="btn-export" class="pill-btn">${esc(t.exportJson)}</button>
      <button type="button" id="btn-theme" class="pill-btn icon-btn" title="${esc(themeLabel)}" aria-label="${esc(themeLabel)}">${themeIcon}</button>
      <button type="button" id="btn-lang" class="pill-btn">${esc(t.langSwitch)}</button>
      <div id="topbar-progress" class="topbar-progress${state.refreshing ? ' active' : ''}" aria-hidden="true"></div>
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
            (e) => {
              const modelName = e.modelLabel || e.model;
              return `<button type="button" class="error-row" data-jump-turn="${esc(e.turnId)}">
              <strong>#${e.turnNumber} · ${fmtClock(e.timestampMs)}</strong> · <span title="${esc(e.model)}">${esc(modelName)}</span> · ${esc(e.account)}${e.accountSub && e.accountSub !== e.account ? ` (${esc(e.accountSub)})` : ''}${e.status ? ` · HTTP ${esc(e.status)}` : ''}
              <div class="muted">${esc(e.message)}</div>
            </button>`;
            }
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
                    (m) => {
                      const displayModel = m.modelLabel || m.model;
                      const modelTitle = displayModel !== m.model ? `${displayModel} (${m.model})` : m.model;
                      const hasSub = Boolean(m.accountSub && m.accountSub !== m.account);
                      const narrowAcct = hasSub ? `${m.account} · ${m.accountSub}` : m.account;
                      return `<tr>
                      <td class="model-name">
                        <span class="model-cell-title" title="${esc(modelTitle)}">${esc(displayModel)}</span>
                        <span class="model-narrow-sub" title="${esc(narrowAcct)}">${esc(narrowAcct)} · ${fmtPct(m.cacheHitRate, 1)}${m.avgTtftMs ? ` · ${fmtDuration(m.avgTtftMs, lang)}` : ''}</span>
                      </td>
                      <td class="col-hide-narrow">
                        <span class="acct-cell">
                          <span class="acct-name" title="${esc(m.account)}">${esc(m.account)}</span>
                          ${hasSub ? `<span class="tag-quiet acct-sub">${esc(m.accountSub)}</span>` : ''}
                        </span>
                      </td>
                      <td class="num">${fmtTps(m.avgTps, lang)}</td>
                      <td class="num col-hide-narrow">${fmtDuration(m.avgTtftMs, lang)}</td>
                      <td class="num col-hide-narrow">${fmtDuration(m.avgDurationMs, lang)}</td>
                      <td class="num col-hide-narrow">${fmtPct(m.cacheHitRate, 1)}</td>
                      <td class="num">${m.requests}${m.errors > 0 ? ` / <span class="err-count">${m.errors}</span>` : ''}</td>
                      <td class="num cost-cell">${fmtCost(m.costUsd)}${m.unpriced > 0 ? ` <span class="unpriced-tag">${esc(t.kpiUnpriced(m.unpriced))}</span>` : ''}</td>
                    </tr>`;
                    }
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
  const distinctSubs = new Set(allTurns.map((x) => x.accountSub).filter(Boolean));
  const multiSub = distinctSubs.size > 1;
  const q = state.turnSearch.trim().toLowerCase();
  let list = allTurns.filter((turn) => {
    if (state.turnFilter === 'chat' && turn.isPrediction) return false;
    if (state.turnFilter === 'errors' && !turn.error) return false;
    if (q) {
      const hay = `${turn.model} ${turn.modelLabel || ''} ${turn.servedModel} ${turn.servedModelLabel || ''} ${turn.account} ${turn.accountSub || ''} ${turn.promptPreview} ${turn.errorMessage || ''}`.toLowerCase();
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
          const reqLabel = turn.modelLabel || turn.model;
          const srvLabel = turn.servedModelLabel || turn.servedModel;
          const modelLabel = turn.swapped && turn.servedModel && turn.servedModel !== turn.model
            ? `${reqLabel} → ${srvLabel}`
            : reqLabel;
          const rawModelTitle = turn.swapped && turn.servedModel && turn.servedModel !== turn.model
            ? `${turn.model} → ${turn.servedModel}`
            : turn.model;
          const showSubBadge = Boolean(multiSub && turn.accountSub && turn.accountSub !== turn.account);

          return `
            <button type="button" class="turn-row ${isSel ? 'selected' : ''}" aria-pressed="${isSel ? 'true' : 'false'}" data-turn-id="${esc(turn.turnId)}">
              <span class="turn-rail">
                <span class="turn-time">${fmtClock(turn.timestampMs)}</span>
                <span class="turn-num">#${turn.turnNumber}</span>
              </span>
              <span class="turn-main">
                <span class="turn-line-1">
                  <span class="turn-model" title="${esc(rawModelTitle)}">${esc(modelLabel)}</span>
                  ${turn.isPrediction ? `<span class="tag-quiet">${esc(t.badgePrediction)}</span>` : ''}
                  ${turn.swapped ? `<span class="tag-swap">${esc(t.badgeSwapped)}</span>` : ''}
                  ${turn.error ? `<span class="tag-err">${esc(t.badgeError)}</span>` : ''}
                  <span class="turn-acct-inline" title="${esc(turn.accountSub && turn.accountSub !== turn.account ? `${turn.account} · ${turn.accountSub}` : turn.account)}">
                    <span class="status-dot ${turn.error ? 'err' : ''}"></span>
                    <span class="turn-acct-name">${esc(turn.account)}</span>
                    ${showSubBadge ? `<span class="tag-quiet acct-sub">${esc(turn.accountSub)}</span>` : ''}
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

  const reqModelLabel = tc.modelLabel || tc.model;
  const servedModelLabel = tc.servedModelLabel || tc.servedModel || reqModelLabel;
  const accountDisplay = tc.accountSub && tc.accountSub !== tc.account
    ? `${tc.account} (${tc.accountSub})`
    : tc.account;

  return `
    <section class="card">
      <div class="card-head">
        <h3 class="card-title">${esc(t.routingTitle(fmtDateTime(tc.timestampMs), tc.turnNumber))}</h3>
        ${tc.error ? `<span class="tag-err">${esc(t.badgeError)}${tc.errorStatus ? ` ${esc(tc.errorStatus)}` : ''}</span>` : ''}
      </div>
      <ul class="rt-steps">
        <li class="flow" title="${esc(tc.model)}">${esc(t.routeFlow(agentName, reqModelLabel, tc.provider || 'unknown'))}</li>
        ${tc.isPrediction ? `<li class="aside">${esc(t.routePredictionNote)}</li>` : ''}
        <li class="${tc.swapped ? 'swap' : 'account'}" title="${esc(tc.servedModel || tc.model)}">${esc(t.routeAccountLine(accountDisplay, servedModelLabel, tc.swapped, reqModelLabel))}</li>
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

  const filteredItems = sortContextItemsForTab(ctx.items, state.contentCategory);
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
          <span class="ctx-route-text" title="${esc(tc.servedModel || tc.model)}">${esc(agentDisplayName(state.snapshot?.session?.agent || ''))} › ${esc(tc.servedModelLabel || tc.servedModel || tc.modelLabel || tc.model)}</span>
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

async function copyTextToClipboard(text) {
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
}

function activeCollapsedSet() {
  return state.drawer.search.trim() ? state.drawer.searchCollapsed : state.drawer.collapsed;
}

function getDrawerToggleAllLabel(t) {
  if (!state.drawer.detail) return t.drawerExpandAll;
  const list = state.drawer.matchedEntries || [];
  const collapsedSet = activeCollapsedSet();
  const anyCollapsed = list.some((e) => collapsedSet.has(e.index));
  return anyCollapsed ? t.drawerExpandAll : t.drawerCollapseAll;
}

function getDrawerCopyAllLabel(t) {
  const d = state.drawer;
  if (d.copiedAll) return t.drawerCopied;
  return d.detail?.hasMore ? t.drawerCopyLoaded : t.drawerCopy;
}

function buildEntryCardInnerHtml(entry, t) {
  const d = state.drawer;
  const isCollapsed = activeCollapsedSet().has(entry.index);
  const singleEntry = (d.detail?.entries?.length || 0) === 1;
  const isExpandedFull = d.fullExpanded.has(entry.index);
  const rawContent = String(entry.content ?? '');
  const snippet = isCollapsed ? summarizeEntryFirstLine(rawContent, 96) : '';
  const timePart = entry.timestampMs ? `${fmtClock(entry.timestampMs)} · ` : '';

  const headHtml = `
    <div class="entry-head" role="button" tabindex="0" aria-expanded="${isCollapsed ? 'false' : 'true'}" data-toggle-entry="${entry.index}">
      <span class="entry-head-left">
        <strong class="entry-head-title">#${entry.index} · ${esc(entry.roleOrTool || entry.title)}</strong>
        ${entry.meta ? `<span class="entry-head-meta" title="${esc(entry.meta)}">${esc(entry.meta)}</span>` : ''}
        ${entry.error ? `<span class="tag-err">${esc(t.badgeError)}</span>` : ''}
        ${isCollapsed && snippet ? `<span class="entry-snippet">${esc(snippet)}</span>` : ''}
      </span>
      <span class="entry-head-right">
        <span>${timePart}${fmtTokens(entry.tokens)} tok</span>
        <button type="button" class="entry-copy-btn" data-copy-entry="${entry.index}">${esc(t.drawerCopyEntry)}</button>
        <span class="entry-chevron" aria-hidden="true">${isCollapsed ? '▸' : '▾'}</span>
      </span>
    </div>
  `;

  if (isCollapsed) {
    return { html: headHtml, isExpanded: false, isFolded: false };
  }

  const sliceInfo = computeEntrySlice(rawContent, {
    expandedFull: isExpandedFull,
    singleEntry,
    query: d.search,
  });
  const baseCheck = computeEntrySlice(rawContent, {
    expandedFull: false,
    singleEntry,
    query: d.search,
  });
  const canToggleFold = sliceInfo.isFolded || (isExpandedFull && baseCheck.isFolded);
  const preHtml = d.search.trim()
    ? highlightEscapedHtml(sliceInfo.text, d.search)
    : esc(sliceInfo.text);
  const sizeLabel = fmtBytes(entry.totalBytes || rawContent.length);
  const foldBarHtml = canToggleFold
    ? `<div class="entry-fold-bar">
        <button type="button" class="entry-fold-btn" data-toggle-full="${entry.index}">
          ${esc(sliceInfo.isFolded ? t.drawerShowFull(sliceInfo.totalLines, sizeLabel) : t.drawerFoldPreview)}
        </button>
      </div>`
    : '';
  const truncatedHtml = entry.truncated
    ? `<div class="entry-truncated-note">${esc(t.drawerTruncated)}</div>`
    : '';

  return {
    html: `${headHtml}<div class="entry-body"><pre class="entry-pre">${preHtml}</pre>${foldBarHtml}${truncatedHtml}</div>`,
    isExpanded: true,
    isFolded: sliceInfo.isFolded,
  };
}

function createEntryCardEl(entry, t) {
  const card = document.createElement('div');
  card.setAttribute('data-entry-card', String(entry.index));
  const { html, isExpanded, isFolded } = buildEntryCardInnerHtml(entry, t);
  card.className = `entry-card${isExpanded ? ' is-expanded' : ''}${isFolded ? ' is-folded' : ''}`;
  card.innerHTML = html;
  return card;
}

function patchEntryCardByIndex(entryIndex) {
  const d = state.drawer;
  const host = drawerRootEl.querySelector('#drawer-entries-host');
  if (!host || !d.detail) return;
  const entry = d.detail.entries.find((e) => e.index === entryIndex);
  if (!entry) return;
  const card = host.querySelector(`[data-entry-card="${entryIndex}"]`);
  if (!card) return;
  const { html, isExpanded, isFolded } = buildEntryCardInnerHtml(entry, tr());
  card.classList.toggle('is-expanded', isExpanded);
  card.classList.toggle('is-folded', isFolded);
  card.innerHTML = html;
}

function updateDrawerHeaderAndToolbar() {
  const d = state.drawer;
  const t = tr();
  const titleEl = drawerRootEl.querySelector('#drawer-title');
  const metaEl = drawerRootEl.querySelector('#drawer-meta');
  const swatchEl = drawerRootEl.querySelector('#drawer-swatch');
  const matchEl = drawerRootEl.querySelector('#drawer-match-info');
  const toggleAllBtn = drawerRootEl.querySelector('#btn-drawer-toggle-all');
  const copyAllBtn = drawerRootEl.querySelector('#btn-drawer-copy');
  const closeBtn = drawerRootEl.querySelector('#btn-drawer-close');
  const searchEl = drawerRootEl.querySelector('#drawer-search');
  const topBtn = drawerRootEl.querySelector('#btn-drawer-top');

  const headerTitle = d.detail ? displayItemLabel(d.detail, t, { includeCount: true }) : d.itemId || '';
  if (titleEl) titleEl.textContent = headerTitle;
  if (metaEl) {
    metaEl.textContent = d.detail
      ? `${t.categories[d.detail.category] || d.detail.category} · ${t.drawerEntries(d.detail.totalEntries)} · ${fmtTokens(d.detail.tokens)} tok`
      : '';
  }
  if (swatchEl && d.detail) {
    swatchEl.className = `swatch k-${d.detail.category || 'tool_results'}`;
  }
  if (matchEl) {
    if (d.detail) {
      const total = d.detail.entries.length;
      const matched = d.search.trim() ? d.matchedEntries.length : total;
      matchEl.textContent = t.drawerMatchCount(matched, total);
      matchEl.hidden = false;
    } else {
      matchEl.hidden = true;
    }
  }
  if (toggleAllBtn) {
    toggleAllBtn.textContent = getDrawerToggleAllLabel(t);
    toggleAllBtn.disabled = !d.detail || d.matchedEntries.length === 0;
  }
  if (copyAllBtn) {
    copyAllBtn.textContent = getDrawerCopyAllLabel(t);
    copyAllBtn.disabled = !d.detail || d.detail.entries.length === 0;
  }
  if (closeBtn) closeBtn.textContent = t.drawerClose;
  if (searchEl) searchEl.placeholder = t.drawerSearchPlaceholder;
  if (topBtn) topBtn.textContent = `↑ ${t.drawerBackToTop}`;
}

function updateDrawerFooter() {
  const d = state.drawer;
  const t = tr();
  const footer = drawerRootEl.querySelector('#drawer-footer');
  if (!footer) return;

  const parts = [];
  if (d.detail) {
    if (d.error) {
      parts.push(`<div class="notice-err" role="alert" style="width:100%;margin:0;">${esc(d.error)}</div>`);
    }
    const remainingLocal = Math.max(0, d.matchedEntries.length - d.renderedCount);
    if (remainingLocal > 0) {
      parts.push(
        `<button type="button" id="btn-drawer-more-local" class="pill-btn">${esc(t.drawerShowMoreLocal(d.renderedCount, d.matchedEntries.length))}</button>`
      );
    }
    const last = d.detail.entries[d.detail.entries.length - 1];
    const shouldShowServerMore = d.detail.hasMore && (remainingLocal === 0 || Boolean(last?.truncated));
    if (shouldShowServerMore) {
      const moreLabel =
        last && last.truncated && last.totalBytes
          ? t.drawerLoadMoreChunk(d.detail.entries.length, d.detail.totalEntries, fmtBytes(last.byteEnd || 0), fmtBytes(last.totalBytes))
          : t.drawerLoadMore(d.detail.entries.length, d.detail.totalEntries);
      parts.push(
        `<button type="button" id="btn-drawer-more" class="pill-btn" ${d.loading ? 'disabled' : ''}>${esc(moreLabel)}</button>`
      );
    }
  }
  footer.innerHTML = parts.join('');
}

function renderDrawerStateMessage() {
  const d = state.drawer;
  const t = tr();
  const host = drawerRootEl.querySelector('#drawer-entries-host');
  if (!host) return;
  if (d.loading && !d.detail) {
    host.innerHTML = renderDrawerLoaderHtml(t);
  } else if (d.error) {
    host.innerHTML = `<div class="notice-err">${esc(d.error)}</div>`;
  }
  updateDrawerHeaderAndToolbar();
  updateDrawerFooter();
}

function appendNextDrawerBatch() {
  const d = state.drawer;
  const host = drawerRootEl.querySelector('#drawer-entries-host');
  if (!host || !d.detail) return;
  const list = d.matchedEntries;
  if (d.renderedCount >= list.length) {
    updateDrawerFooter();
    return;
  }
  const t = tr();
  const frag = document.createDocumentFragment();
  const end = Math.min(list.length, d.renderedCount + DRAWER_BATCH_SIZE);
  for (let i = d.renderedCount; i < end; i++) {
    frag.appendChild(createEntryCardEl(list[i], t));
  }
  host.appendChild(frag);
  d.renderedCount = end;
  updateDrawerFooter();
}

function renderDrawerEntries({ reset = true } = {}) {
  const d = state.drawer;
  const t = tr();
  const host = drawerRootEl.querySelector('#drawer-entries-host');
  const bodyEl = drawerRootEl.querySelector('#drawer-body');
  if (!host || !d.detail) return;

  d.matchedEntries = filterDrawerEntries(d.detail.entries, d.search);
  if (reset) {
    d.renderedCount = 0;
    host.innerHTML = '';
    if (bodyEl) bodyEl.scrollTop = 0;
  }
  updateDrawerHeaderAndToolbar();

  if (d.matchedEntries.length === 0) {
    host.innerHTML = `<div class="empty-state">${esc(t.drawerNoMatch)}</div>`;
    updateDrawerFooter();
    return;
  }
  appendNextDrawerBatch();
}

function refreshDrawerChromeForLang() {
  if (!state.drawer.open) return;
  updateDrawerHeaderAndToolbar();
  if (state.drawer.detail) {
    const host = drawerRootEl.querySelector('#drawer-entries-host');
    if (host) {
      const scrollTop = drawerRootEl.querySelector('#drawer-body')?.scrollTop || 0;
      const t = tr();
      const frag = document.createDocumentFragment();
      for (let i = 0; i < Math.min(state.drawer.renderedCount, state.drawer.matchedEntries.length); i++) {
        frag.appendChild(createEntryCardEl(state.drawer.matchedEntries[i], t));
      }
      host.innerHTML = '';
      host.appendChild(frag);
      const bodyEl = drawerRootEl.querySelector('#drawer-body');
      if (bodyEl) bodyEl.scrollTop = scrollTop;
    }
    updateDrawerFooter();
  } else {
    renderDrawerStateMessage();
  }
}

function mountDrawerShell() {
  const d = state.drawer;
  const t = tr();
  if (d.observer) {
    d.observer.disconnect();
    d.observer = null;
  }
  if (d.scrollEl && d.scrollHandler) {
    d.scrollEl.removeEventListener('scroll', d.scrollHandler);
  }
  document.body.classList.add('drawer-open');
  drawerRootEl.innerHTML = `
    <div id="drawer-backdrop" class="drawer-backdrop" role="dialog" aria-modal="true" aria-labelledby="drawer-title">
      <div class="drawer-panel">
        <div class="drawer-head">
          <div class="drawer-head-main">
            <span id="drawer-swatch" class="swatch k-tool_results"></span>
            <div class="drawer-head-text">
              <div id="drawer-title" class="drawer-title">${esc(d.itemId || '')}</div>
              <div id="drawer-meta" class="drawer-meta"></div>
            </div>
          </div>
          <button type="button" id="btn-drawer-close" class="pill-btn">${esc(t.drawerClose)}</button>
        </div>
        <div class="drawer-toolbar">
          <input id="drawer-search" class="turn-search" type="search" value="${esc(d.search)}" placeholder="${esc(t.drawerSearchPlaceholder)}" />
          <span id="drawer-match-info" class="drawer-match-info" hidden></span>
          <button type="button" id="btn-drawer-toggle-all" class="pill-btn" disabled>${esc(t.drawerExpandAll)}</button>
          <button type="button" id="btn-drawer-copy" class="pill-btn" disabled>${esc(t.drawerCopy)}</button>
        </div>
        <div id="drawer-body" class="drawer-body">
          <div id="drawer-entries-host" class="drawer-entries-host"></div>
          <div id="drawer-sentinel" class="drawer-sentinel"></div>
          <div id="drawer-footer" class="drawer-footer"></div>
        </div>
        <button type="button" id="btn-drawer-top" class="drawer-top-btn" hidden>↑ ${esc(t.drawerBackToTop)}</button>
      </div>
    </div>
  `;
  bindDrawerEvents();
  renderDrawerStateMessage();
  const focusTarget = drawerRootEl.querySelector('#drawer-search') || drawerRootEl.querySelector('#btn-drawer-close');
  if (focusTarget && typeof focusTarget.focus === 'function') {
    try { focusTarget.focus(); } catch { /* ignore */ }
  }
}

function bindDrawerEvents() {
  const d = state.drawer;
  const backdrop = drawerRootEl.querySelector('#drawer-backdrop');
  const closeBtn = drawerRootEl.querySelector('#btn-drawer-close');
  const searchEl = drawerRootEl.querySelector('#drawer-search');
  const toggleAllBtn = drawerRootEl.querySelector('#btn-drawer-toggle-all');
  const copyAllBtn = drawerRootEl.querySelector('#btn-drawer-copy');
  const hostEl = drawerRootEl.querySelector('#drawer-entries-host');
  const bodyEl = drawerRootEl.querySelector('#drawer-body');
  const sentinelEl = drawerRootEl.querySelector('#drawer-sentinel');
  const footerEl = drawerRootEl.querySelector('#drawer-footer');
  const topBtn = drawerRootEl.querySelector('#btn-drawer-top');

  closeBtn?.addEventListener('click', closeDrawer);
  backdrop?.addEventListener('click', (e) => {
    if (e.target === backdrop) closeDrawer();
  });

  searchEl?.addEventListener('input', (e) => {
    const val = e.target.value;
    if (d.searchTimer) {
      clearTimeout(d.searchTimer);
      d.searchTimer = null;
    }
    const apply = () => {
      d.searchTimer = null;
      const prevHas = Boolean(d.search.trim());
      const nextHas = Boolean(val.trim());
      if (d.search !== val && nextHas && (!prevHas || val !== d.search)) {
        d.searchCollapsed = new Set();
      }
      d.search = val;
      if (d.detail) renderDrawerEntries({ reset: true });
    };
    if (!val.trim()) apply();
    else d.searchTimer = setTimeout(apply, 120);
  });

  toggleAllBtn?.addEventListener('click', () => {
    if (!d.detail) return;
    const list = d.matchedEntries;
    const collapsedSet = activeCollapsedSet();
    const anyCollapsed = list.some((e) => collapsedSet.has(e.index));
    if (anyCollapsed) {
      for (const e of list) collapsedSet.delete(e.index);
    } else {
      for (const e of list) collapsedSet.add(e.index);
    }
    renderDrawerEntries({ reset: true });
  });

  copyAllBtn?.addEventListener('click', async () => {
    const detail = d.detail;
    if (!detail) return;
    const text = detail.entries.map((e) => `--- #${e.index} ${e.roleOrTool || e.title} ---\n${e.content}`).join('\n\n');
    await copyTextToClipboard(text);
    d.copiedAll = true;
    updateDrawerHeaderAndToolbar();
    setTimeout(() => {
      d.copiedAll = false;
      if (d.open) updateDrawerHeaderAndToolbar();
    }, 1500);
  });

  const handleToggleEntry = (target) => {
    const idx = Number(target.getAttribute('data-toggle-entry'));
    if (!Number.isFinite(idx)) return;
    const collapsedSet = activeCollapsedSet();
    if (collapsedSet.has(idx)) collapsedSet.delete(idx);
    else collapsedSet.add(idx);
    patchEntryCardByIndex(idx);
    updateDrawerHeaderAndToolbar();
  };

  hostEl?.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest?.('[data-copy-entry]');
    if (copyBtn) {
      e.stopPropagation();
      const idx = Number(copyBtn.getAttribute('data-copy-entry'));
      const entry = d.detail?.entries?.find((x) => x.index === idx);
      if (!entry) return;
      await copyTextToClipboard(String(entry.content ?? ''));
      const t = tr();
      copyBtn.textContent = t.drawerCopied;
      setTimeout(() => {
        if (copyBtn.isConnected) copyBtn.textContent = tr().drawerCopyEntry;
      }, 1500);
      return;
    }
    const foldBtn = e.target.closest?.('[data-toggle-full]');
    if (foldBtn) {
      e.stopPropagation();
      const idx = Number(foldBtn.getAttribute('data-toggle-full'));
      if (d.fullExpanded.has(idx)) d.fullExpanded.delete(idx);
      else d.fullExpanded.add(idx);
      patchEntryCardByIndex(idx);
      return;
    }
    const headEl = e.target.closest?.('[data-toggle-entry]');
    if (headEl) {
      handleToggleEntry(headEl);
    }
  });

  hostEl?.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const headEl = e.target.closest?.('[data-toggle-entry]');
    if (!headEl || e.target.closest?.('[data-copy-entry]')) return;
    e.preventDefault();
    handleToggleEntry(headEl);
  });

  footerEl?.addEventListener('click', (e) => {
    if (e.target.closest?.('#btn-drawer-more-local')) {
      appendNextDrawerBatch();
    } else if (e.target.closest?.('#btn-drawer-more')) {
      void openContextItem(d.itemId, { append: true });
    }
  });

  if (bodyEl) {
    d.scrollEl = bodyEl;
    d.scrollHandler = () => {
      if (topBtn) topBtn.hidden = bodyEl.scrollTop <= 420;
    };
    bodyEl.addEventListener('scroll', d.scrollHandler, { passive: true });
  }
  topBtn?.addEventListener('click', () => {
    bodyEl?.scrollTo?.({ top: 0, behavior: 'smooth' });
  });

  if (typeof IntersectionObserver === 'function' && bodyEl && sentinelEl) {
    d.observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((ent) => ent.isIntersecting)) {
          if (d.detail && d.renderedCount < d.matchedEntries.length) {
            appendNextDrawerBatch();
          }
        }
      },
      { root: bodyEl, rootMargin: '300px' }
    );
    d.observer.observe(sentinelEl);
  }
}

function render() {
  applyTheme();
  const t = tr();
  const lang = currentLang();
  document.documentElement.lang = lang;

  // Only preserve focus if the focused element lives inside #app (never disrupt drawer typing/IME).
  const activeEl = document.activeElement;
  const shouldRestoreFocus = Boolean(activeEl && appEl.contains(activeEl) && activeEl.id);
  const activeId = shouldRestoreFocus ? activeEl.id : null;
  const selStart = shouldRestoreFocus && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;

  let mainHtml = '';
  if (state.error) {
    mainHtml += `<div class="notice-err">${esc(state.error)}</div>`;
  }
  if (!state.snapshot && !state.error) {
    mainHtml += renderInitialLoaderHtml(t, state.loadingStageIdx);
  } else if (state.snapshot && !state.snapshot.session) {
    mainHtml += `<div class="empty-state"><h3>${esc(t.noSession)}</h3><p>${esc(t.noSessionHint)}</p></div>`;
  } else if (state.snapshot) {
    const notices = [];
    if (state.snapshot.transcriptTruncated) notices.push(t.noticeTruncatedTranscript);
    if (state.snapshot.usageLogTruncated) notices.push(t.noticeTruncatedUsageLog);
    if (state.snapshot.turnsDropped > 0) notices.push(t.noticeTurnsDropped(state.snapshot.turnsDropped));
    const noticesHtml = notices.length
      ? notices.map((n) => `<div class="notice-line">${esc(n)}</div>`).join('')
      : '';
    mainHtml += `
      <div class="content-wrap${state.switchingSession ? ' is-switching' : ''}">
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

  appEl.innerHTML = renderTopbar(t) + mainHtml;
  syncLoadingStageTicker();
  bindEvents();

  if (activeId) {
    const el = appEl.querySelector(`#${CSS.escape ? CSS.escape(activeId) : activeId}`);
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
    void loadSnapshot({ preserveTurn: false, refreshContext: true, showProgress: true, switching: true, force: true });
  });

  document.getElementById('btn-pred')?.addEventListener('click', () => {
    const cur = typeof state.includePredictions === 'boolean'
      ? state.includePredictions
      : state.snapshot?.settings?.includePredictions !== false;
    state.includePredictions = !cur;
    void loadSnapshot({ preserveTurn: true, refreshContext: true, showProgress: true, force: true });
  });

  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    void loadSnapshot({ preserveTurn: true, refreshContext: true, showProgress: true, force: true });
  });

  document.getElementById('btn-theme')?.addEventListener('click', () => {
    const cur = currentThemePref();
    state.themeOverride = cur === 'auto' ? 'light' : cur === 'light' ? 'dark' : 'auto';
    render();
  });

  document.getElementById('btn-lang')?.addEventListener('click', () => {
    state.langOverride = currentLang() === 'zh-CN' ? 'en' : 'zh-CN';
    render();
    refreshDrawerChromeForLang();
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
}

function getDrawerFocusableElements() {
  const panel = drawerRootEl.querySelector('.drawer-panel');
  if (!panel) return [];
  return [...panel.querySelectorAll('button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.hidden && el.getClientRects().length > 0);
}

document.addEventListener('keydown', (e) => {
  if (!state.drawer.open) return;
  if (e.key === 'Escape') {
    closeDrawer();
    return;
  }
  if (e.key === 'Tab') {
    const focusables = getDrawerFocusableElements();
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    if (e.shiftKey) {
      if (active === first || !drawerRootEl.contains(active)) {
        e.preventDefault();
        last.focus();
      }
    } else if (active === last || !drawerRootEl.contains(active)) {
      e.preventDefault();
      first.focus();
    }
  }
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
