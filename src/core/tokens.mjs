// Token accounting normalizer, TPS/TTFT/Cache math, and CJK-aware BPE token estimator.
// CRITICAL CONTRACT:
// - NormalizedUsage.input ALWAYS means uncached (new) input tokens ONLY.
// - Gateway CSV / usage.jsonl, Claude message.usage, and Antigravity transcripts report uncached input_tokens.
// - Raw Codex transcripts report input_tokens INCLUSIVE of cached_input_tokens (total_tokens = input_tokens + output_tokens).

export function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning: 0,
  };
}

function nonNegInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

/**
 * Normalizes uncached-style usage (gateway telemetry, Claude, Antigravity).
 */
export function normalizeUncachedUsage({
  input = 0,
  output = 0,
  cacheRead = 0,
  cacheWrite = 0,
  cacheWrite5m = 0,
  cacheWrite1h = 0,
  reasoning = 0,
} = {}) {
  const cw = nonNegInt(cacheWrite);
  const cw5 = nonNegInt(cacheWrite5m);
  const cw1 = nonNegInt(cacheWrite1h);
  const resolvedCw = Math.max(cw, cw5 + cw1);
  return {
    input: nonNegInt(input),
    output: nonNegInt(output),
    cacheRead: nonNegInt(cacheRead),
    cacheWrite: resolvedCw,
    cacheWrite5m: cw5,
    cacheWrite1h: cw1,
    reasoning: nonNegInt(reasoning),
  };
}

/**
 * Normalizes Codex raw transcript usage where `input_tokens` ALREADY includes `cached_input_tokens`.
 */
export function normalizeCodexInclusiveUsage(raw = {}) {
  const rawInput = nonNegInt(raw.input_tokens);
  const cacheRead = nonNegInt(raw.cached_input_tokens ?? raw.cache_read_input_tokens);
  const cacheWrite = nonNegInt(raw.cache_write_input_tokens ?? raw.cache_creation_input_tokens);
  const uncachedInput = Math.max(0, rawInput - cacheRead - cacheWrite);
  const output = nonNegInt(raw.output_tokens);
  const reasoning = nonNegInt(raw.reasoning_output_tokens ?? raw.reasoning_tokens);
  return {
    input: uncachedInput,
    output,
    cacheRead,
    cacheWrite,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    reasoning,
  };
}

export function addUsage(target, delta) {
  target.input += nonNegInt(delta?.input);
  target.output += nonNegInt(delta?.output);
  target.cacheRead += nonNegInt(delta?.cacheRead);
  target.cacheWrite += nonNegInt(delta?.cacheWrite);
  target.cacheWrite5m = (target.cacheWrite5m || 0) + nonNegInt(delta?.cacheWrite5m);
  target.cacheWrite1h = (target.cacheWrite1h || 0) + nonNegInt(delta?.cacheWrite1h);
  target.reasoning += nonNegInt(delta?.reasoning);
  return target;
}

export function totalPromptTokens(usage) {
  if (!usage) return 0;
  return nonNegInt(usage.input) + nonNegInt(usage.cacheRead) + nonNegInt(usage.cacheWrite);
}

export function totalAllTokens(usage) {
  if (!usage) return 0;
  return totalPromptTokens(usage) + nonNegInt(usage.output);
}

export function cacheHitRate(usage) {
  const prompt = totalPromptTokens(usage);
  if (prompt <= 0) return 0;
  return Math.min(1, nonNegInt(usage.cacheRead) / prompt);
}

/**
 * Computes decode duration (ms) excluding TTFT when both are valid, plus output tokens per second.
 */
export function computeTimingMetrics({ durationMs = null, ttftMs = null, outputTokens = 0, flowMs = null } = {}) {
  const dur = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : null;
  const ttft = Number.isFinite(ttftMs) && ttftMs > 0 ? ttftMs : null;
  const flow = Number.isFinite(flowMs) && flowMs > 0 ? flowMs : null;
  const out = nonNegInt(outputTokens);

  let decodeMs = null;
  if (flow !== null && flow >= 50) {
    decodeMs = flow;
  } else if (dur !== null && ttft !== null && dur > ttft + 50) {
    decodeMs = dur - ttft;
  } else if (dur !== null) {
    decodeMs = dur;
  }

  const tps = decodeMs !== null && decodeMs > 0 && out > 0 ? out / (decodeMs / 1000) : null;
  return {
    durationMs: dur,
    ttftMs: ttft,
    decodeMs,
    tps: tps !== null && Number.isFinite(tps) ? tps : null,
  };
}

/**
 * CJK + ASCII/code heuristic token estimator used to distribute context window items.
 */
export function estimateTextTokens(text) {
  if (!text) return 0;
  const s = typeof text === 'string' ? text : JSON.stringify(text);
  if (!s) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0xff00 && code <= 0xffef)
    ) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.round(cjk * 0.68 + other / 3.8 + 4));
}

export function healthStatusForRatio(ratio) {
  if (ratio >= 0.85) return 'critical';
  if (ratio >= 0.65) return 'warning';
  return 'healthy';
}
