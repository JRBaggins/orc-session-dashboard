// Orca trusted-worker entry point for orc-session-dashboard.
// Exposes typed panel handlers:
//   - dashboard.snapshot: sessions list + active session KPIs, models/accounts, errors, turns
//   - dashboard.turnContext: selected turn's routing/timing + context window breakdown
//   - dashboard.contextItem: paginated full raw content of a clicked context item
import { buildContextItemDetail, buildTurnContext } from './core/context-builder.mjs';
import { buildMergedSession } from './core/merger.mjs';
import { createCatalogLoader } from './node/catalog-loader.mjs';
import { createMagpieReader } from './node/magpie-reader.mjs';
import { createOrcaAccountReader } from './node/orca-accounts.mjs';
import { createSessionLocator } from './node/session-locator.mjs';

const ANSWER_MAX_BYTES = 880 * 1024; // Strictly below Orca's 1 MiB IPC cap
const SETTINGS_TTL_MS = 8_000;
const WORKSPACES_TTL_MS = 10_000;

let activeWorker = null;

export default async function activate(orca) {
  activeWorker = await startWorker(orca);
}

export async function deactivate() {
  const w = activeWorker;
  activeWorker = null;
  await w?.stop();
}

function formatCompactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function formatShortUsd(usd) {
  if (usd === null || usd === undefined) return '—';
  const v = Number(usd);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v === 0) return '$0';
  if (v >= 10) return `$${v.toFixed(1)}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  return `$${v.toFixed(3)}`;
}

function clipText(val, maxLen = 200) {
  const s = String(val ?? '');
  return s.length <= maxLen ? s : `${s.slice(0, Math.max(0, maxLen - 1))}\u2026`;
}

function jsonBytes(obj) {
  return Buffer.byteLength(JSON.stringify(obj), 'utf8');
}

export async function startWorker(
  orca,
  { now = () => Date.now(), home, magpieBin = '', orcaBin = '', catalogPaths = null, notifyMs = 500 } = {}
) {
  const gateway = createMagpieReader({ home, magpieBin, now });
  const orcaAccountsReader = createOrcaAccountReader({ home, orcaBin, now });
  const catalogLoader = createCatalogLoader({ home, catalogPaths });
  const locator = createSessionLocator({ home });

  let settings = {
    at: -Infinity,
    language: 'auto',
    theme: 'auto',
    includePredictions: true,
    pollIntervalSeconds: 4,
    claudeDir: '',
    codexDir: '',
  };
  let workspacesCache = { at: -Infinity, rows: [] };
  let context = null;
  let lastSessionsById = new Map();
  let lastMergedById = new Map();
  let lastParsedById = new Map();
  let lastCatalog = null;
  let lastSnapshotSummary = '';
  let notifyTimer = null;
  let stopped = false;
  let chain = Promise.resolve();
  const disposables = [];

  const log = (msg) => {
    try {
      orca.log?.(`Session Dashboard: ${msg}`);
    } catch {
      // ignore logging failures
    }
  };

  const has = (method) => {
    try {
      return orca.host?.has?.(method) === true;
    } catch {
      return false;
    }
  };

  const call = async (method, params) => {
    if (!has(method)) return null;
    try {
      return params === undefined ? await orca.host.call(method) : await orca.host.call(method, params);
    } catch (err) {
      log(`${method} failed: ${err?.code ?? ''} ${err?.message ?? err}`);
      return null;
    }
  };

  async function readSettings() {
    if (now() - settings.at < SETTINGS_TTL_MS) return settings;
    const raw = (await call('settings.get'))?.settings ?? {};
    const next = {
      at: now(),
      language: ['auto', 'zh-CN', 'en'].includes(raw.language) ? raw.language : 'auto',
      theme: ['auto', 'light', 'dark'].includes(raw.theme) ? raw.theme : 'auto',
      includePredictions: raw.includePredictions !== false,
      pollIntervalSeconds: Math.max(2, Math.min(30, Number(raw.pollIntervalSeconds) || 4)),
      claudeDir: typeof raw.claudeDir === 'string' ? raw.claudeDir.trim() : '',
      codexDir: typeof raw.codexDir === 'string' ? raw.codexDir.trim() : '',
    };
    if (next.claudeDir !== settings.claudeDir || next.codexDir !== settings.codexDir) {
      locator.setDirs({ claudeDir: next.claudeDir, codexDir: next.codexDir });
    }
    settings = next;
    return settings;
  }

  async function listWorkspaces() {
    if (now() - workspacesCache.at < WORKSPACES_TTL_MS) return workspacesCache.rows;
    const res = await call('workspace.list', { includeStatus: true }) ?? await call('workspace.list');
    const rows = Array.isArray(res?.workspaces) ? res.workspaces.filter((r) => r && typeof r.id === 'string') : [];
    workspacesCache = { at: now(), rows };
    return rows;
  }

  function findFocusedRow(rows, ctx) {
    if (!ctx) return null;
    return (
      rows.find((r) => ctx.workspaceId && r.id === ctx.workspaceId) ??
      rows.find((r) => r.name === ctx.displayName && (r.branch ?? '') === (ctx.branch ?? '')) ??
      rows.find((r) => r.name === ctx.displayName) ??
      null
    );
  }

  async function updateStatusBar(session, merged) {
    if (!has('statusBar.update')) return;
    if (!session || !merged) {
      await call('statusBar.update', {
        id: 'session-usage',
        text: 'Session',
        tone: 'neutral',
        tooltip: 'Session Dashboard: no active session',
      });
      return;
    }
    const { kpis } = merged;
    const pct = `${Math.round((kpis.cacheHitRate || 0) * 100)}%`;
    const cost = formatShortUsd(kpis.costUsd);
    const text = `${formatCompactTokens(kpis.totalTokens)} · ${pct} · ${cost}`;
    const tone = kpis.errors > 0 ? 'warning' : 'neutral';
    const tooltip = `${session.title} — ${kpis.requests} req, ${kpis.errors} err, cache ${pct}, ${cost}`;
    await call('statusBar.update', { id: 'session-usage', text, tone, tooltip });
  }

  async function buildSnapshot(input = {}) {
    const cfg = await readSettings();
    const includePredictions =
      typeof input?.includePredictions === 'boolean' ? input.includePredictions : cfg.includePredictions;

    context = (await call('workspace.readContext')) ?? context;
    const rows = await listWorkspaces();
    const focusedRow = findFocusedRow(rows, context);
    const wantedWorkspaceId = typeof input?.workspaceId === 'string' && input.workspaceId ? input.workspaceId : null;
    const activeRow = (wantedWorkspaceId && rows.find((r) => r.id === wantedWorkspaceId)) || focusedRow;
    const cwd = activeRow?.path || '';

    const [agentsRes, gatewaySessions, activeAccounts, orcaAccounts, catalog] = await Promise.all([
      call('agents.list', activeRow?.id ? { workspaceId: activeRow.id } : undefined),
      gateway.listSessions(),
      gateway.readActiveAccounts(),
      orcaAccountsReader.readAccounts(),
      catalogLoader.load(),
    ]);
    const paneAccounts = await locator.readPaneAccountLabels(orcaAccounts);
    lastCatalog = catalog;

    const liveAgents = Array.isArray(agentsRes?.agents) ? agentsRes.agents : [];
    const hostSessions = [];

    const sessions = await locator.discoverSessions({
      cwd,
      magpieSessions: gatewaySessions,
      liveAgents,
      hostSessions,
    });
    lastSessionsById = new Map(sessions.map((s) => [s.id, s]));

    // When a workspace is focused, never silently fall back to an unrelated workspace's session.
    const requestedSessionId = typeof input?.sessionId === 'string' && input.sessionId ? input.sessionId : null;
    const selectedSession =
      (requestedSessionId && lastSessionsById.get(requestedSessionId)) ||
      sessions.find((s) => s.matchesWorkspace && s.running) ||
      sessions.find((s) => s.matchesWorkspace) ||
      (!activeRow ? sessions[0] : null) ||
      null;

    if (!selectedSession) {
      await updateStatusBar(null, null);
      return {
        generatedAt: now(),
        settings: {
          language: cfg.language,
          theme: cfg.theme,
          includePredictions,
          pollIntervalSeconds: cfg.pollIntervalSeconds,
        },
        gatewayAvailable: gateway.isAvailable(),
        usageLogTruncated: gateway.isIndexTruncated(),
        transcriptTruncated: false,
        workspace: activeRow
          ? { id: activeRow.id, name: activeRow.name, branch: activeRow.branch ?? '', path: activeRow.path }
          : null,
        sessions: sessions.map((s) => ({
          id: s.id,
          agent: s.agent,
          title: clipText(s.title, 120),
          cwd: clipText(s.cwd, 240),
          updatedAt: s.updatedAt,
          cost: s.cost,
          running: s.running,
          matchesWorkspace: s.matchesWorkspace,
        })),
        selectedSessionId: null,
        session: null,
        kpis: null,
        models: [],
        errors: [],
        turns: [],
      };
    }

    const [parsed, gatewayRows] = await Promise.all([
      locator.parseSession(selectedSession),
      gateway.usageForSession(selectedSession.id),
    ]);

    if (parsed) lastParsedById.set(selectedSession.id, parsed);
    const paneAccount =
      (selectedSession.terminalId && paneAccounts[selectedSession.terminalId]) ||
      paneAccounts[selectedSession.id] ||
      null;

    const merged = buildMergedSession({
      parsed: parsed || { agentKind: selectedSession.agent, turns: [], contextEvents: [], shapes: {} },
      magpieRows: gatewayRows,
      activeAccounts,
      orcaAccounts,
      paneAccount,
      includePredictions,
      sessionMeta: selectedSession,
      catalog,
    });
    lastMergedById.set(selectedSession.id, merged);

    await updateStatusBar(selectedSession, merged);

    // Build concise summary string for command output
    lastSnapshotSummary =
      `${selectedSession.title} (${selectedSession.agent})\n` +
      `Tokens: ${formatCompactTokens(merged.kpis.totalTokens)} ` +
      `(in ${formatCompactTokens(merged.kpis.inputTokens)}, out ${formatCompactTokens(merged.kpis.outputTokens)}, cache ${formatCompactTokens(merged.kpis.cacheReadTokens)})\n` +
      `Requests: ${merged.kpis.requests} (${merged.kpis.errors} errors) | Cache: ${(merged.kpis.cacheHitRate * 100).toFixed(2)}% | ` +
      `TPS: ${merged.kpis.avgTps ? merged.kpis.avgTps.toFixed(1) : '-'} tok/s | Cost: ${formatShortUsd(merged.kpis.costUsd)}`;

    // Compact turns for snapshot IPC (bounded field lengths; exclude eventCursor/shapeHash details)
    const turnPayload = merged.turns.map((t) => ({
      turnId: t.turnId,
      turnNumber: t.turnNumber,
      timestampMs: t.timestampMs,
      model: clipText(t.model, 120),
      modelLabel: clipText(t.modelLabel || t.model, 120),
      servedModel: clipText(t.servedModel, 120),
      servedModelLabel: clipText(t.servedModelLabel || t.servedModel, 120),
      provider: clipText(t.provider, 80),
      account: clipText(t.account, 120),
      accountSub: clipText(t.accountSub || '', 80),
      accountSource: t.accountSource,
      effort: t.effort ? clipText(t.effort, 40) : null,
      swapped: t.swapped,
      kind: clipText(t.kind, 48),
      isPrediction: t.isPrediction,
      usage: t.usage,
      promptTokens: t.promptTokens,
      totalTokens: t.totalTokens,
      cacheHitRate: t.cacheHitRate,
      durationMs: t.durationMs,
      ttftMs: t.ttftMs,
      decodeMs: t.decodeMs,
      tps: t.tps,
      costUsd: t.costUsd,
      costSource: t.costSource,
      error: t.error,
      errorStatus: t.errorStatus,
      errorMessage: t.errorMessage ? clipText(t.errorMessage, 240) : null,
      promptPreview: clipText(t.promptPreview, 140),
      replyPreview: clipText(t.replyPreview, 140),
      roundNumber: t.roundNumber,
    }));

    const payload = {
      generatedAt: now(),
      settings: {
        language: cfg.language,
        theme: cfg.theme,
        includePredictions,
        pollIntervalSeconds: cfg.pollIntervalSeconds,
      },
      gatewayAvailable: gateway.isAvailable(),
      usageLogTruncated: gateway.isIndexTruncated(),
      transcriptTruncated: Boolean(parsed?.truncated),
      workspace: activeRow
        ? { id: activeRow.id, name: clipText(activeRow.name, 120), branch: clipText(activeRow.branch ?? '', 120), path: activeRow.path }
        : null,
      sessions: sessions.map((s) => ({
        id: s.id,
        agent: s.agent,
        title: clipText(s.title, 120),
        cwd: clipText(s.cwd, 240),
        updatedAt: s.updatedAt,
        cost: s.cost,
        running: s.running,
        matchesWorkspace: s.matchesWorkspace,
      })),
      selectedSessionId: selectedSession.id,
      session: {
        id: selectedSession.id,
        agent: selectedSession.agent,
        title: clipText(parsed?.title && parsed.title !== 'Session' ? parsed.title : selectedSession.title, 160),
        cwd: clipText(parsed?.cwd || selectedSession.cwd, 260),
        running: selectedSession.running,
        updatedAt: selectedSession.updatedAt,
        activeAccountHint: merged.activeAccountHint ? clipText(merged.activeAccountHint, 120) : null,
      },
      kpis: merged.kpis,
      models: merged.models.map((m) => ({
        ...m,
        model: clipText(m.model, 120),
        modelLabel: clipText(m.modelLabel || m.model, 120),
        account: clipText(m.account, 120),
        accountSub: clipText(m.accountSub || '', 80),
        provider: clipText(m.provider, 80),
      })),
      errors: merged.errors.slice(0, 100).map((e) => ({
        ...e,
        model: clipText(e.model, 120),
        modelLabel: clipText(e.modelLabel || e.model, 120),
        account: clipText(e.account, 120),
        accountSub: clipText(e.accountSub || '', 80),
        message: clipText(e.message, 240),
      })),
      hiddenPredictionsCount: merged.hiddenPredictionsCount,
      turnsDropped: 0,
      errorsDropped: Math.max(0, merged.errors.length - 100),
      turns: turnPayload,
    };

    // Enforce IPC ceiling strictly below ANSWER_MAX_BYTES (880 KiB) without mutating turnId lookup keys.
    if (jsonBytes(payload) >= ANSWER_MAX_BYTES) {
      payload.turns = payload.turns.map((t) => ({
        ...t,
        promptPreview: clipText(t.promptPreview, 64),
        replyPreview: clipText(t.replyPreview, 64),
        errorMessage: t.errorMessage ? clipText(t.errorMessage, 96) : null,
      }));
      payload.errors = payload.errors.slice(0, 30).map((e) => ({ ...e, message: clipText(e.message, 96) }));
      payload.errorsDropped = Math.max(payload.errorsDropped, merged.errors.length - payload.errors.length);
    }
    while (jsonBytes(payload) >= ANSWER_MAX_BYTES && payload.turns.length > 1) {
      const cut = Math.max(1, Math.ceil(payload.turns.length / 4));
      const nextLen = Math.max(1, payload.turns.length - cut);
      payload.turnsDropped += payload.turns.length - nextLen;
      payload.turns = payload.turns.slice(payload.turns.length - nextLen);
    }
    if (jsonBytes(payload) >= ANSWER_MAX_BYTES && payload.errors.length > 0) {
      payload.errorsDropped += payload.errors.length;
      payload.errors = [];
    }
    if (jsonBytes(payload) >= ANSWER_MAX_BYTES) {
      payload.sessions = payload.sessions.slice(0, 10);
      payload.models = payload.models.slice(0, 20);
    }
    if (jsonBytes(payload) >= ANSWER_MAX_BYTES && payload.turns.length > 0) {
      payload.turnsDropped += payload.turns.length;
      payload.turns = [];
    }

    return payload;
  }

  async function ensureSessionLoaded(sessionId) {
    if (!sessionId) return { parsed: null, merged: null };
    let parsed = lastParsedById.get(sessionId) || null;
    let merged = lastMergedById.get(sessionId) || null;
    if (!parsed || !merged) {
      await buildSnapshot({ sessionId });
      parsed = lastParsedById.get(sessionId) || null;
      merged = lastMergedById.get(sessionId) || null;
    }
    return { parsed, merged };
  }

  async function buildTurnContextHandler(input = {}) {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : '';
    const turnId = typeof input?.turnId === 'string' ? input.turnId : '';
    const { parsed, merged } = await ensureSessionLoaded(sessionId);
    if (!parsed || !merged) return { error: 'session_not_found' };

    const turn = turnId
      ? merged.turns.find((t) => t.turnId === turnId) || null
      : merged.turns[merged.turns.length - 1] || null;
    if (!turn) return { error: 'turn_not_found' };

    const ctx = buildTurnContext(parsed, turn, { catalog: lastCatalog });
    ctx.items = ctx.items.map((it) => ({
      ...it,
      title: clipText(it.title, 200),
      badge: clipText(it.badge, 48),
      preview: clipText(it.preview, 120),
    }));
    ctx.itemsTruncated = 0;

    const rawRouting = turn.routing || {};
    const safeRouting = {
      routeId: rawRouting.routeId ? clipText(rawRouting.routeId, 120) : null,
      host: rawRouting.host ? clipText(rawRouting.host, 160) : null,
      endpoint: rawRouting.endpoint ? clipText(rawRouting.endpoint, 240) : null,
      requestedModel: clipText(rawRouting.requestedModel || turn.model, 120),
      requestedModelLabel: clipText(rawRouting.requestedModelLabel || turn.modelLabel || turn.model, 120),
      servedModel: clipText(rawRouting.servedModel || turn.servedModel, 120),
      servedModelLabel: clipText(rawRouting.servedModelLabel || turn.servedModelLabel || turn.servedModel, 120),
      provider: clipText(rawRouting.provider || turn.provider, 80),
      swapped: Boolean(rawRouting.swapped),
      account: clipText(rawRouting.account || turn.account, 120),
      accountSub: clipText(rawRouting.accountSub || turn.accountSub || '', 80),
      accountSource: clipText(rawRouting.accountSource || turn.accountSource, 48),
      effort: rawRouting.effort ? clipText(rawRouting.effort, 40) : null,
      kind: clipText(rawRouting.kind || 'chat', 48),
      status: rawRouting.status ?? 200,
      upBytes: Number(rawRouting.upBytes) > 0 ? Number(rawRouting.upBytes) : null,
      downBytes: Number(rawRouting.downBytes) > 0 ? Number(rawRouting.downBytes) : null,
      ws: Boolean(rawRouting.ws),
      gatewayMs: Number.isFinite(Number(rawRouting.gatewayMs)) ? Number(rawRouting.gatewayMs) : null,
      ttftMs: Number.isFinite(Number(rawRouting.ttftMs)) ? Number(rawRouting.ttftMs) : null,
      firstReasoningMs: Number.isFinite(Number(rawRouting.firstReasoningMs)) ? Number(rawRouting.firstReasoningMs) : null,
      firstTextMs: Number.isFinite(Number(rawRouting.firstTextMs)) ? Number(rawRouting.firstTextMs) : null,
      decodeMs: Number.isFinite(Number(rawRouting.decodeMs)) ? Number(rawRouting.decodeMs) : null,
      durationMs: Number.isFinite(Number(rawRouting.durationMs)) ? Number(rawRouting.durationMs) : null,
      source: clipText(rawRouting.source || 'transcript', 32),
    };

    const result = {
      sessionId,
      turnId: turn.turnId,
      turnNumber: turn.turnNumber,
      timestampMs: turn.timestampMs,
      model: clipText(turn.model, 120),
      modelLabel: clipText(turn.modelLabel || turn.model, 120),
      servedModel: clipText(turn.servedModel, 120),
      servedModelLabel: clipText(turn.servedModelLabel || turn.servedModel, 120),
      provider: clipText(turn.provider, 80),
      account: clipText(turn.account, 120),
      accountSub: clipText(turn.accountSub || '', 80),
      accountSource: turn.accountSource,
      effort: turn.effort ? clipText(turn.effort, 40) : null,
      isPrediction: turn.isPrediction,
      swapped: turn.swapped,
      error: turn.error,
      errorStatus: turn.errorStatus,
      errorMessage: turn.errorMessage ? clipText(turn.errorMessage, 320) : null,
      tps: turn.tps,
      costUsd: turn.costUsd,
      costSource: turn.costSource,
      routing: safeRouting,
      context: ctx,
    };

    // Iteratively compact previews and trim tail items until strictly below ANSWER_MAX_BYTES.
    if (jsonBytes(result) >= ANSWER_MAX_BYTES) {
      result.context.items = result.context.items.map((it) => ({ ...it, preview: '' }));
    }
    while (jsonBytes(result) >= ANSWER_MAX_BYTES && result.context.items.length > 0) {
      const keep = result.context.items.length > 10 ? Math.max(10, Math.floor(result.context.items.length * 0.7)) : result.context.items.length - 1;
      result.context.itemsTruncated += result.context.items.length - keep;
      result.context.items = result.context.items.slice(0, keep);
    }
    return result;
  }

  async function buildContextItemHandler(input = {}) {
    const sessionId = typeof input?.sessionId === 'string' ? input.sessionId : '';
    const turnId = typeof input?.turnId === 'string' ? input.turnId : '';
    const itemId = typeof input?.itemId === 'string' ? input.itemId : '';
    const offset = Number(input?.offset) || 0;
    const byteOffset = Number(input?.byteOffset) || 0;
    const limitBytes = Number(input?.limitBytes) || 620 * 1024;

    const { parsed, merged } = await ensureSessionLoaded(sessionId);
    if (!parsed || !merged) return { error: 'session_not_found' };

    const turn = merged.turns.find((t) => t.turnId === turnId);
    if (!turn) return { error: 'turn_not_found' };

    const detail = buildContextItemDetail(parsed, turn, itemId, { offset, byteOffset, limitBytes });
    if (!detail) return { error: 'item_not_found' };
    const response = {
      sessionId,
      turnId: turn.turnId,
      turnNumber: turn.turnNumber,
      detail,
    };
    if (jsonBytes(response) >= ANSWER_MAX_BYTES) {
      const smaller = buildContextItemDetail(parsed, turn, itemId, { offset, byteOffset, limitBytes: 256 * 1024 });
      return { sessionId, turnId: turn.turnId, turnNumber: turn.turnNumber, detail: smaller };
    }
    return response;
  }

  function scheduleNotify() {
    if (stopped || notifyTimer) return;
    notifyTimer = setTimeout(() => {
      notifyTimer = null;
      try {
        orca.panels?.post?.('dashboard.changed', { at: now() });
      } catch {
        // panel may not be open
      }
    }, notifyMs);
    notifyTimer.unref?.();
  }

  const register = (fn) => {
    try {
      const disp = fn();
      if (disp?.dispose) disposables.push(disp);
    } catch (err) {
      log(`registration error: ${err?.message ?? err}`);
    }
  };

  register(() => orca.panels?.handle('dashboard.snapshot', (input) => {
    const next = chain.then(() => buildSnapshot(input));
    chain = next.catch((err) => log(`snapshot failed: ${err?.stack ?? err}`));
    return next;
  }));

  register(() => orca.panels?.handle('dashboard.turnContext', (input) => {
    const next = chain.then(() => buildTurnContextHandler(input));
    chain = next.catch((err) => log(`turnContext failed: ${err?.stack ?? err}`));
    return next;
  }));

  register(() => orca.panels?.handle('dashboard.contextItem', (input) => {
    const next = chain.then(() => buildContextItemHandler(input));
    chain = next.catch((err) => log(`contextItem failed: ${err?.stack ?? err}`));
    return next;
  }));

  register(() => orca.commands?.register('sessionDashboard.summary', async () => {
    await buildSnapshot({});
    return lastSnapshotSummary || 'No active session detected.';
  }));

  register(() => orca.events?.on('agent.status.changed', () => scheduleNotify()));
  register(() => orca.events?.on('workspace.changed', (payload) => {
    context = payload?.context ?? null;
    workspacesCache.at = -Infinity;
    scheduleNotify();
  }));
  register(() => orca.hooks?.on('agent.tool.after', () => scheduleNotify()));

  log('worker activated');

  return {
    buildSnapshot,
    buildTurnContext: buildTurnContextHandler,
    buildContextItem: buildContextItemHandler,
    async stop() {
      stopped = true;
      clearTimeout(notifyTimer);
      for (const d of disposables) {
        try {
          d.dispose();
        } catch {
          // ignore
        }
      }
      await chain;
    },
  };
}
