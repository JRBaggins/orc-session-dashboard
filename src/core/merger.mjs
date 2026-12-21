// Merges parsed transcript turns with local gateway routing/usage records and account metadata
// into unified Session KPIs, Model/Account breakdown, Errors list, and Turn ("Tune") list.
import { formatModelDisplayName, formatSubscriptionLabel } from './model-labels.mjs';
import { calculateTurnCost } from './pricing.mjs';
import {
  addUsage,
  cacheHitRate,
  computeTimingMetrics,
  emptyUsage,
  normalizeUncachedUsage,
  totalAllTokens,
  totalPromptTokens,
} from './tokens.mjs';

const AGENT_DEFAULT_PROVIDER = {
  claude: 'anthropic',
  codex: 'openai',
  agy: 'google',
};

const AGENT_OWN_LOGIN_LABEL = {
  claude: "Claude's own sign-in",
  codex: "Codex's own sign-in",
  agy: "Antigravity's own sign-in",
};

function normalizeBuiltInBucket(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'session-unknown') return null;
  if (s === 'codex' || s === 'openai') return 'codex';
  if (s === 'claude' || s === 'anthropic' || s === 'claude-desktop' || s === 'claude-code') return 'claude';
  if (s === 'agy' || s === 'antigravity' || s === 'google' || s === 'google-vertex') return 'agy';
  return null;
}

function inferSubscriptionBucket({ magpieRow = null, agentKind = 'codex' }) {
  const explicitProv = String(magpieRow?.provider || '').trim();
  const cleanProv = explicitProv && explicitProv.toLowerCase() !== 'session-unknown' ? explicitProv : '';
  if (cleanProv) {
    const builtIn = normalizeBuiltInBucket(cleanProv);
    if (builtIn) return { bucket: builtIn, isCustomProvider: false };
    return { bucket: cleanProv, isCustomProvider: true };
  }

  const sessProv = String(magpieRow?.session_provider || '').trim();
  const cleanSessProv = sessProv && sessProv.toLowerCase() !== 'session-unknown' ? sessProv : '';
  if (cleanSessProv) {
    const builtIn = normalizeBuiltInBucket(cleanSessProv);
    if (builtIn) return { bucket: builtIn, isCustomProvider: false };
    return { bucket: cleanSessProv, isCustomProvider: true };
  }

  const rowAgent = normalizeBuiltInBucket(magpieRow?.agent);
  if (rowAgent) return { bucket: rowAgent, isCustomProvider: false };

  return { bucket: normalizeBuiltInBucket(agentKind) || agentKind || 'codex', isCustomProvider: false };
}

function lookupGatewayAccount(bucket, activeAccounts) {
  if (!activeAccounts || typeof activeAccounts !== 'object') return null;
  if (Array.isArray(activeAccounts._all)) {
    const matches = activeAccounts._all.filter(
      (a) => a && a.user && (a.agent === bucket || (bucket === 'agy' && a.agent === 'antigravity'))
    );
    if (matches.length > 0) {
      return matches.find((a) => a.active === true) || matches[0];
    }
  }
  const direct = activeAccounts[bucket] || (bucket === 'agy' ? activeAccounts.antigravity : null);
  return direct && direct.user ? direct : null;
}

function lookupPlanForEmail(bucket, email, activeAccounts, orcaAccounts) {
  const emailLower = String(email ?? '').trim().toLowerCase();
  if (!emailLower) return '';
  if (activeAccounts && typeof activeAccounts === 'object') {
    if (Array.isArray(activeAccounts._all)) {
      const hit = activeAccounts._all.find(
        (a) =>
          a &&
          (a.agent === bucket || (bucket === 'agy' && a.agent === 'antigravity')) &&
          String(a.user || '').trim().toLowerCase() === emailLower &&
          a.plan
      );
      if (hit) return String(hit.plan);
    }
    const direct = activeAccounts[bucket] || (bucket === 'agy' ? activeAccounts.antigravity : null);
    if (direct && String(direct.user || '').trim().toLowerCase() === emailLower && direct.plan) {
      return String(direct.plan);
    }
  }
  const local = orcaAccounts?.localProfiles?.[bucket];
  if (local && String(local.email || '').trim().toLowerCase() === emailLower && local.plan) {
    return String(local.plan);
  }
  return '';
}

function lookupAuthMethod(bucket, email, orcaAccounts) {
  const entry = orcaAccounts?.byAgent?.[bucket];
  if (!entry) return '';
  const emailLower = String(email ?? '').trim().toLowerCase();
  if (emailLower && Array.isArray(entry.accounts)) {
    const hit = entry.accounts.find((a) => String(a.email || '').trim().toLowerCase() === emailLower && a.authMethod);
    if (hit) return String(hit.authMethod);
  }
  return typeof entry.authMethod === 'string' ? entry.authMethod : '';
}

function resolveAccount({
  magpieRow = null,
  agentKind = 'codex',
  paneAccount = null,
  activeAccounts = {},
  orcaAccounts = null,
}) {
  const { bucket, isCustomProvider } = inferSubscriptionBucket({ magpieRow, agentKind });

  if (magpieRow) {
    const direct =
      (magpieRow.provider_account || '').trim() ||
      (magpieRow.session_account || '').trim() ||
      (magpieRow.providerAccount || '').trim() ||
      (magpieRow.provider_key_name || '').trim();
    if (direct) {
      const plan = isCustomProvider ? '' : lookupPlanForEmail(bucket, direct, activeAccounts, orcaAccounts);
      const authMethod = isCustomProvider ? '' : lookupAuthMethod(bucket, direct, orcaAccounts);
      return {
        label: direct,
        sub: formatSubscriptionLabel(bucket, plan, authMethod),
        source: 'gateway',
      };
    }
  }

  if (!isCustomProvider && paneAccount && typeof paneAccount === 'string' && paneAccount.trim()) {
    const label = paneAccount.trim();
    const plan = lookupPlanForEmail(bucket, label, activeAccounts, orcaAccounts);
    const authMethod = lookupAuthMethod(bucket, label, orcaAccounts);
    return {
      label,
      sub: formatSubscriptionLabel(bucket, plan, authMethod),
      source: 'orca-pane',
    };
  }

  // Never stamp a third-party provider without an explicit account with the user's OAuth login email.
  if (isCustomProvider) {
    return {
      label: bucket,
      sub: bucket,
      source: 'provider',
    };
  }

  const orcaAcct = orcaAccounts?.byAgent?.[bucket];
  if (orcaAcct?.email) {
    const label = orcaAcct.email.trim();
    const plan = lookupPlanForEmail(bucket, label, activeAccounts, orcaAccounts);
    const authMethod = lookupAuthMethod(bucket, label, orcaAccounts);
    return {
      label,
      sub: formatSubscriptionLabel(bucket, plan, authMethod),
      source: 'orca-account',
    };
  }

  const gwAcct = lookupGatewayAccount(bucket, activeAccounts);
  if (gwAcct?.user) {
    const label = String(gwAcct.user).trim();
    const plan = String(gwAcct.plan || '').trim();
    const authMethod = lookupAuthMethod(bucket, label, orcaAccounts);
    return {
      label,
      sub: formatSubscriptionLabel(bucket, plan, authMethod),
      source: 'gateway-account',
    };
  }

  const localAcct = orcaAccounts?.localProfiles?.[bucket];
  if (localAcct?.email) {
    const label = String(localAcct.email).trim();
    const plan = String(localAcct.plan || '').trim();
    return {
      label,
      sub: formatSubscriptionLabel(bucket, plan),
      source: 'local-profile',
    };
  }

  return {
    label: AGENT_OWN_LOGIN_LABEL[bucket] || 'Default sign-in',
    sub: formatSubscriptionLabel(bucket),
    source: 'default',
  };
}

function nearestTurnIndex(turns, rowTimeMs) {
  if (!turns.length || !Number.isFinite(rowTimeMs)) return 0;
  let best = 0;
  let bestDiff = Infinity;
  for (let i = 0; i < turns.length; i++) {
    const diff = Math.abs((turns[i].timestampMs ?? 0) - rowTimeMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = i;
    }
  }
  return best;
}

/**
 * Matches Magpie rows against transcript turns and builds the merged session snapshot.
 */
export function buildMergedSession({
  parsed,
  magpieRows = [],
  activeAccounts = {},
  orcaAccounts = null,
  paneAccount = null,
  includePredictions = true,
  sessionMeta = {},
  catalog = null,
}) {
  const agentKind = parsed?.agentKind || sessionMeta.agent || 'codex';
  const transcriptTurns = Array.isArray(parsed?.turns) ? parsed.turns : [];
  const usedRowIndices = new Set();
  const mergedTurns = [];

  const rowsWithMs = magpieRows.map((row, idx) => ({
    row,
    idx,
    timeMs: Number.isFinite(row.timeMs) ? row.timeMs : Date.parse(row.time || row.t || ''),
    out: Number(row.output_tokens ?? row.out ?? 0) || 0,
    cacheRead: Number(row.cache_read_tokens ?? row.cache_read ?? 0) || 0,
    responseId: String(row.response_id || '').trim(),
    requestId: String(row.request_id || '').trim(),
  }));

  function takeMatchingRow(turn) {
    // 1. Exact response_id or request_id match
    if (turn.responseId) {
      const hit = rowsWithMs.find((r) => !usedRowIndices.has(r.idx) && r.responseId && r.responseId === turn.responseId);
      if (hit) {
        usedRowIndices.add(hit.idx);
        return hit.row;
      }
    }
    if (turn.requestId) {
      const hit = rowsWithMs.find((r) => !usedRowIndices.has(r.idx) && r.requestId && r.requestId === turn.requestId);
      if (hit) {
        usedRowIndices.add(hit.idx);
        return hit.row;
      }
    }
    // 2. Nearest timestamp + matching (output_tokens, cache_read_tokens) within 15s
    const tMs = turn.timestampMs ?? 0;
    const tOut = turn.usage?.output ?? 0;
    const tCache = turn.usage?.cacheRead ?? 0;
    let best = null;
    let bestScore = Infinity;
    for (const r of rowsWithMs) {
      if (usedRowIndices.has(r.idx)) continue;
      if (r.row.kind === 'composer_predictions') continue;
      if (!Number.isFinite(r.timeMs)) continue;
      const dt = Math.abs(r.timeMs - tMs);
      if (dt > 15_000) continue;
      const tokenMatch = r.out === tOut && r.cacheRead === tCache;
      const score = tokenMatch ? dt : dt + 10_000;
      if (tokenMatch || (Math.abs(r.out - tOut) <= 2 && Math.abs(r.cacheRead - tCache) <= 64)) {
        if (score < bestScore) {
          bestScore = score;
          best = r;
        }
      }
    }
    if (best) {
      usedRowIndices.add(best.idx);
      return best.row;
    }
    return null;
  }

  for (const turn of transcriptTurns) {
    const mRow = takeMatchingRow(turn);
    const usage = mRow
      ? normalizeUncachedUsage({
          input: mRow.input_tokens ?? mRow.in ?? turn.usage?.input,
          output: mRow.output_tokens ?? mRow.out ?? turn.usage?.output,
          cacheRead: mRow.cache_read_tokens ?? mRow.cache_read ?? turn.usage?.cacheRead,
          cacheWrite: mRow.cache_write_tokens ?? mRow.cache_write ?? turn.usage?.cacheWrite,
          cacheWrite5m: mRow.cache_write_5m_tokens ?? turn.usage?.cacheWrite5m ?? 0,
          cacheWrite1h: mRow.cache_write_1h_tokens ?? turn.usage?.cacheWrite1h ?? 0,
          reasoning: mRow.reasoning_tokens ?? mRow.reasoning ?? turn.usage?.reasoning,
        })
      : turn.usage || emptyUsage();

    const model = String(mRow?.requested_model || mRow?.req || mRow?.model || turn.model || 'unknown');
    const servedModel = String(mRow?.served_model || mRow?.served || mRow?.model || turn.model || model);
    const modelLabel = formatModelDisplayName(model, { catalog });
    const servedModelLabel = formatModelDisplayName(servedModel, { catalog });
    const provider = String(
      mRow?.provider && mRow.provider !== 'session-unknown'
        ? mRow.provider
        : parsed?.modelProvider || AGENT_DEFAULT_PROVIDER[agentKind] || 'unknown'
    );
    const swapped = mRow?.swapped === true || mRow?.swapped === 'true' || (Boolean(servedModel) && servedModel !== model);
    const effort = mRow?.effort || turn.effort || null;
    const durationMs = mRow && Number(mRow.duration_ms ?? mRow.ms) > 0 ? Number(mRow.duration_ms ?? mRow.ms) : turn.durationMs;
    const ttftMs = mRow && Number(mRow.ttft_ms) > 0 ? Number(mRow.ttft_ms) : turn.ttftMs;
    const flowMs = mRow && Number(mRow.flow_ms) > 0 ? Number(mRow.flow_ms) : null;
    const timing = computeTimingMetrics({
      durationMs,
      ttftMs,
      flowMs,
      outputTokens: usage.output,
    });

    const ledgerCost = mRow && mRow.cost_usd !== '' && mRow.cost_usd !== null && mRow.cost_usd !== undefined ? Number(mRow.cost_usd) : NaN;
    const serviceTier = String(mRow?.service_tier || mRow?.tier_served || mRow?.tier_sent || mRow?.tier_asked || turn.serviceTier || '');
    const estCost = calculateTurnCost(servedModel || model, usage, { serviceTier, provider, catalog });
    const costUsd = Number.isFinite(ledgerCost) && ledgerCost >= 0 ? ledgerCost : estCost;
    const costSource = Number.isFinite(ledgerCost) && ledgerCost >= 0 ? 'ledger' : estCost !== null ? 'catalog' : 'unknown';

    const isError =
      turn.error === true ||
      mRow?.error === true ||
      mRow?.error === 'true' ||
      (Number(mRow?.status) >= 400);
    const errorMessage = mRow?.error_message || turn.errorMessage || null;
    const errorStatus = Number.isFinite(Number(mRow?.status)) && Number(mRow.status) > 0 ? Number(mRow.status) : turn.errorStatus ?? (isError ? 0 : 200);
    const account = resolveAccount({ magpieRow: mRow, agentKind, paneAccount, activeAccounts, orcaAccounts });
    const kind = String(mRow?.kind || 'chat');
    const isPrediction = kind === 'composer_predictions';

    const routing = {
      routeId: mRow?.route_id || null,
      host: mRow?.host || null,
      endpoint: mRow?.endpoint || null,
      requestedModel: model,
      requestedModelLabel: modelLabel,
      servedModel,
      servedModelLabel,
      provider,
      swapped,
      account: account.label,
      accountSub: account.sub,
      accountSource: account.source,
      effort,
      kind,
      status: errorStatus,
      upBytes: Number(mRow?.up_bytes) > 0 ? Number(mRow.up_bytes) : null,
      downBytes: Number(mRow?.down_bytes) > 0 ? Number(mRow.down_bytes) : null,
      ws: mRow?.ws === true,
      gatewayMs: Number.isFinite(Number(mRow?.gateway_ms)) ? Number(mRow.gateway_ms) : null,
      ttftMs: timing.ttftMs,
      firstReasoningMs: Number(mRow?.first_reasoning_ms) > 0 ? Number(mRow.first_reasoning_ms) : null,
      firstTextMs: Number(mRow?.first_text_ms) > 0 ? Number(mRow.first_text_ms) : null,
      decodeMs: timing.decodeMs,
      durationMs: timing.durationMs,
      source: mRow ? 'gateway' : 'transcript',
    };

    mergedTurns.push({
      turnId: turn.turnId,
      eventCursor: turn.eventCursor,
      shapeHash: turn.shapeHash ?? null,
      timestampMs: turn.timestampMs ?? (Number.isFinite(Date.parse(mRow?.time || '')) ? Date.parse(mRow.time) : Date.now()),
      model,
      modelLabel,
      servedModel,
      servedModelLabel,
      provider,
      account: account.label,
      accountSub: account.sub,
      accountSource: account.source,
      effort,
      swapped,
      kind,
      isPrediction,
      usage,
      promptTokens: totalPromptTokens(usage),
      totalTokens: totalAllTokens(usage),
      cacheHitRate: cacheHitRate(usage),
      durationMs: timing.durationMs,
      ttftMs: timing.ttftMs,
      decodeMs: timing.decodeMs,
      tps: timing.tps,
      costUsd,
      costSource,
      error: isError,
      errorStatus,
      errorMessage,
      errorType: mRow?.error_type || null,
      promptPreview: turn.promptPreview || '',
      replyPreview: turn.replyPreview || '',
      roundNumber: turn.roundNumber || 1,
      routing,
    });
  }

  // Add unmatched Magpie-only rows (e.g., composer_predictions and upstream failed attempts)
  for (const r of rowsWithMs) {
    if (usedRowIndices.has(r.idx)) continue;
    const mRow = r.row;
    const usage = normalizeUncachedUsage({
      input: mRow.input_tokens ?? mRow.in,
      output: mRow.output_tokens ?? mRow.out,
      cacheRead: mRow.cache_read_tokens ?? mRow.cache_read,
      cacheWrite: mRow.cache_write_tokens ?? mRow.cache_write,
      cacheWrite5m: mRow.cache_write_5m_tokens ?? 0,
      cacheWrite1h: mRow.cache_write_1h_tokens ?? 0,
      reasoning: mRow.reasoning_tokens ?? mRow.reasoning,
    });
    const model = String(mRow.requested_model || mRow.req || mRow.model || 'unknown');
    const servedModel = String(mRow.served_model || mRow.served || mRow.model || model);
    const modelLabel = formatModelDisplayName(model, { catalog });
    const servedModelLabel = formatModelDisplayName(servedModel, { catalog });
    const provider = String(
      mRow.provider && mRow.provider !== 'session-unknown'
        ? mRow.provider
        : parsed?.modelProvider || AGENT_DEFAULT_PROVIDER[agentKind] || 'unknown'
    );
    const swapped = mRow.swapped === true || mRow.swapped === 'true' || (Boolean(servedModel) && servedModel !== model);
    const timing = computeTimingMetrics({
      durationMs: Number(mRow.duration_ms ?? mRow.ms) > 0 ? Number(mRow.duration_ms ?? mRow.ms) : null,
      ttftMs: Number(mRow.ttft_ms) > 0 ? Number(mRow.ttft_ms) : null,
      flowMs: Number(mRow.flow_ms) > 0 ? Number(mRow.flow_ms) : null,
      outputTokens: usage.output,
    });
    const ledgerCost = mRow.cost_usd !== '' && mRow.cost_usd !== null && mRow.cost_usd !== undefined ? Number(mRow.cost_usd) : NaN;
    const serviceTier = String(mRow.service_tier || mRow.tier_served || mRow.tier_sent || mRow.tier_asked || '');
    const estCost = calculateTurnCost(servedModel || model, usage, { serviceTier, provider, catalog });
    const costUsd = Number.isFinite(ledgerCost) && ledgerCost >= 0 ? ledgerCost : estCost;
    const costSource = Number.isFinite(ledgerCost) && ledgerCost >= 0 ? 'ledger' : estCost !== null ? 'catalog' : 'unknown';
    const isError = mRow.error === true || mRow.error === 'true' || Number(mRow.status) >= 400;
    const account = resolveAccount({ magpieRow: mRow, agentKind, paneAccount, activeAccounts, orcaAccounts });
    const kind = String(mRow.kind || 'chat');
    const isPrediction = kind === 'composer_predictions';

    // Attach to the nearest transcript turn's context state so clicking this row still displays its context window
    const refIdx = nearestTurnIndex(transcriptTurns, r.timeMs);
    const refTurn = transcriptTurns[refIdx];

    mergedTurns.push({
      turnId: `gw:${mRow.route_id || mRow.response_id || r.idx + 1}`,
      eventCursor: refTurn ? refTurn.eventCursor : (parsed?.contextEvents?.length ?? 0),
      shapeHash: refTurn?.shapeHash ?? null,
      timestampMs: Number.isFinite(r.timeMs) ? r.timeMs : Date.now(),
      model,
      modelLabel,
      servedModel,
      servedModelLabel,
      provider,
      account: account.label,
      accountSub: account.sub,
      accountSource: account.source,
      effort: mRow.effort || null,
      swapped,
      kind,
      isPrediction,
      usage,
      promptTokens: totalPromptTokens(usage),
      totalTokens: totalAllTokens(usage),
      cacheHitRate: cacheHitRate(usage),
      durationMs: timing.durationMs,
      ttftMs: timing.ttftMs,
      decodeMs: timing.decodeMs,
      tps: timing.tps,
      costUsd,
      costSource,
      error: isError,
      errorStatus: Number.isFinite(Number(mRow.status)) ? Number(mRow.status) : isError ? 0 : 200,
      errorMessage: mRow.error_message || null,
      errorType: mRow.error_type || null,
      promptPreview: refTurn?.promptPreview || (isPrediction ? 'Composer prediction' : ''),
      replyPreview: isError ? mRow.error_message || 'Request error' : '',
      roundNumber: refTurn?.roundNumber || 1,
      routing: {
        routeId: mRow.route_id || null,
        host: mRow.host || null,
        endpoint: mRow.endpoint || null,
        requestedModel: model,
        requestedModelLabel: modelLabel,
        servedModel,
        servedModelLabel,
        provider,
        swapped,
        account: account.label,
        accountSub: account.sub,
        accountSource: account.source,
        effort: mRow.effort || null,
        kind,
        status: Number.isFinite(Number(mRow.status)) ? Number(mRow.status) : isError ? 0 : 200,
        upBytes: Number(mRow.up_bytes) > 0 ? Number(mRow.up_bytes) : null,
        downBytes: Number(mRow.down_bytes) > 0 ? Number(mRow.down_bytes) : null,
        ws: mRow.ws === true,
        gatewayMs: null,
        ttftMs: timing.ttftMs,
        firstReasoningMs: Number(mRow.first_reasoning_ms) > 0 ? Number(mRow.first_reasoning_ms) : null,
        firstTextMs: Number(mRow.first_text_ms) > 0 ? Number(mRow.first_text_ms) : null,
        decodeMs: timing.decodeMs,
        durationMs: timing.durationMs,
        source: 'gateway',
      },
    });
  }

  mergedTurns.sort((a, b) => a.timestampMs - b.timestampMs);
  mergedTurns.forEach((t, idx) => {
    t.turnNumber = idx + 1;
  });

  const visibleTurns = includePredictions ? mergedTurns : mergedTurns.filter((t) => !t.isPrediction);

  // Aggregate session KPIs & per-model/account breakdown
  const totalsUsage = emptyUsage();
  let costSum = 0;
  let pricedCount = 0;
  let ledgerCostCount = 0;
  let unpricedCount = 0;
  let errorCount = 0;
  let swappedCount = 0;
  let predictionCount = 0;
  let upBytes = 0;
  let downBytes = 0;
  let timedCount = 0;
  let decodeOutSum = 0;
  let decodeMsSum = 0;
  let ttftMsSum = 0;
  let ttftCount = 0;
  let durMsSum = 0;
  let durCount = 0;

  const modelGroups = new Map();
  const errors = [];

  for (const t of visibleTurns) {
    addUsage(totalsUsage, t.usage);
    if (t.costUsd !== null && Number.isFinite(t.costUsd)) {
      costSum += t.costUsd;
      pricedCount += 1;
      if (t.costSource === 'ledger') ledgerCostCount += 1;
    } else {
      unpricedCount += 1;
    }
    if (t.error) {
      errorCount += 1;
      errors.push({
        turnId: t.turnId,
        turnNumber: t.turnNumber,
        timestampMs: t.timestampMs,
        model: t.servedModel || t.model,
        modelLabel: t.servedModelLabel || t.modelLabel,
        account: t.account,
        accountSub: t.accountSub || '',
        status: t.errorStatus,
        errorType: t.errorType || null,
        message: t.errorMessage || 'Unknown request error',
      });
    }
    if (t.swapped) swappedCount += 1;
    if (t.isPrediction) predictionCount += 1;
    if (t.routing?.upBytes) upBytes += t.routing.upBytes;
    if (t.routing?.downBytes) downBytes += t.routing.downBytes;
    if (t.decodeMs !== null && t.decodeMs > 0 && t.usage.output > 0) {
      timedCount += 1;
      decodeOutSum += t.usage.output;
      decodeMsSum += t.decodeMs;
    }
    if (t.ttftMs !== null && t.ttftMs > 0) {
      ttftCount += 1;
      ttftMsSum += t.ttftMs;
    }
    if (t.durationMs !== null && t.durationMs > 0) {
      durCount += 1;
      durMsSum += t.durationMs;
    }

    const key = `${t.servedModel || t.model}||${t.account}||${t.accountSub || ''}||${t.provider}`;
    let mg = modelGroups.get(key);
    if (!mg) {
      mg = {
        model: t.servedModel || t.model,
        modelLabel: t.servedModelLabel || t.modelLabel,
        account: t.account,
        accountSub: t.accountSub || '',
        accountSource: t.accountSource,
        provider: t.provider,
        usage: emptyUsage(),
        requests: 0,
        errors: 0,
        costUsd: 0,
        unpriced: 0,
        decodeOut: 0,
        decodeMs: 0,
        ttftSum: 0,
        ttftCount: 0,
        durSum: 0,
        durCount: 0,
      };
      modelGroups.set(key, mg);
    }
    addUsage(mg.usage, t.usage);
    mg.requests += 1;
    if (t.error) mg.errors += 1;
    if (t.costUsd !== null && Number.isFinite(t.costUsd)) mg.costUsd += t.costUsd;
    else mg.unpriced += 1;
    if (t.decodeMs !== null && t.decodeMs > 0 && t.usage.output > 0) {
      mg.decodeOut += t.usage.output;
      mg.decodeMs += t.decodeMs;
    }
    if (t.ttftMs !== null && t.ttftMs > 0) {
      mg.ttftSum += t.ttftMs;
      mg.ttftCount += 1;
    }
    if (t.durationMs !== null && t.durationMs > 0) {
      mg.durSum += t.durationMs;
      mg.durCount += 1;
    }
  }

  const models = [...modelGroups.values()]
    .map((mg) => ({
      model: mg.model,
      modelLabel: mg.modelLabel,
      account: mg.account,
      accountSub: mg.accountSub,
      accountSource: mg.accountSource,
      provider: mg.provider,
      totalTokens: totalAllTokens(mg.usage),
      inputTokens: mg.usage.input,
      outputTokens: mg.usage.output,
      cacheReadTokens: mg.usage.cacheRead,
      cacheWriteTokens: mg.usage.cacheWrite,
      cacheHitRate: cacheHitRate(mg.usage),
      requests: mg.requests,
      errors: mg.errors,
      costUsd: mg.unpriced === mg.requests && mg.requests > 0 ? null : mg.costUsd,
      unpriced: mg.unpriced,
      avgTps: mg.decodeMs > 0 ? mg.decodeOut / (mg.decodeMs / 1000) : null,
      avgTtftMs: mg.ttftCount > 0 ? mg.ttftSum / mg.ttftCount : null,
      avgDurationMs: mg.durCount > 0 ? mg.durSum / mg.durCount : null,
    }))
    .sort((a, b) => b.totalTokens - a.totalTokens || b.requests - a.requests);

  const requests = visibleTurns.length;
  const successRate = requests > 0 ? (requests - errorCount) / requests : 1;

  // Prefer Claude's recorded cost-state total when ledger data did not price the full session.
  const claudeTotalCost =
    agentKind === 'claude' &&
    parsed?.costState &&
    Number.isFinite(parsed.costState.totalCostUsd) &&
    parsed.costState.totalCostUsd >= 0 &&
    includePredictions &&
    ledgerCostCount === 0
      ? parsed.costState.totalCostUsd
      : null;

  let finalCostUsd = null;
  let costSource = 'unknown';
  let finalUnpriced = unpricedCount;
  if (claudeTotalCost !== null) {
    finalCostUsd = claudeTotalCost;
    costSource = 'claude-cost-state';
    finalUnpriced = 0;
  } else if (pricedCount > 0) {
    finalCostUsd = costSum;
    costSource = ledgerCostCount === pricedCount ? 'ledger' : ledgerCostCount > 0 ? 'mixed' : 'catalog';
  } else if (requests === 0) {
    finalCostUsd = 0;
    costSource = 'none';
  }

  return {
    kpis: {
      totalTokens: totalAllTokens(totalsUsage),
      inputTokens: totalsUsage.input,
      outputTokens: totalsUsage.output,
      cacheReadTokens: totalsUsage.cacheRead,
      cacheWriteTokens: totalsUsage.cacheWrite,
      reasoningTokens: totalsUsage.reasoning,
      requests,
      errors: errorCount,
      successRate,
      swapped: swappedCount,
      predictions: predictionCount,
      upBytes,
      downBytes,
      costUsd: finalCostUsd,
      costSource,
      unpricedCount: finalUnpriced,
      cacheHitRate: cacheHitRate(totalsUsage),
      avgTps: decodeMsSum > 0 ? decodeOutSum / (decodeMsSum / 1000) : null,
      avgTtftMs: ttftCount > 0 ? ttftMsSum / ttftCount : null,
      avgDurationMs: durCount > 0 ? durMsSum / durCount : null,
      timedCount,
      ttftCount,
    },
    models,
    errors,
    turns: visibleTurns,
    hiddenPredictionsCount: includePredictions ? 0 : mergedTurns.length - visibleTurns.length,
    activeAccountHint: (() => {
      const orcaAcct = orcaAccounts?.byAgent?.[agentKind];
      if (orcaAcct?.email) {
        const plan = lookupPlanForEmail(agentKind, orcaAcct.email, activeAccounts, orcaAccounts);
        return plan ? `${orcaAcct.email} (${plan})` : orcaAcct.email;
      }
      const active = activeAccounts[agentKind] || activeAccounts[agentKind === 'agy' ? 'antigravity' : agentKind];
      if (!active || !active.user || active.active !== true) return null;
      return active.plan ? `${active.user} (${active.plan})` : active.user;
    })(),
  };
}
