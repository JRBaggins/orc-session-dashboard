// Multi-tier model pricing engine (USD per 1M tokens) and context window limits.
// Supports:
// - Dynamic local model catalog override (passed in via `catalog`)
// - Exact verified 2026 built-in catalog fallback
// - Canonical model aliases & effort/mode suffix stripping
// - Context-size pricing tiers (e.g., > 272K, > 200K, > 100K)
// - 5m vs 1h prompt cache write pricing split
// - Service tier multipliers (priority/fast: 2.0x, flex/batch: 0.5x)
export const PRICES_AS_OF = '2026-12';

const EFFORT_SUFFIXES = [
  '-extra-high',
  '-xhigh',
  '-high',
  '-medium',
  '-low',
  '-minimal',
  '-thinking',
  '-fast',
  '-tiered',
];

const MODEL_ALIASES = {
  'gemini-pro-orchestrator-neon': 'gemini-4-neon',
  'gemini-pro-orchestrator-carbon': 'gemini-4-carbon',
  'gemini-pro-orchestrator': 'gemini-4-carbon',
  'gemini-flash-worker-agy': 'gemini-4-hydrogen',
  'gemini-4-hydrogen-tiered-high': 'gemini-4-hydrogen',
  'gemini-helium': 'gemini-4-hydrogen',
  'deepseek-v4-flash': 'deepseek-flash',
  'deepseek-v4.1-flash': 'deepseek-flash',
};

const CODEX_DISPLAY_WINDOW = 272_000;

// Verified official rates (USD per 1M tokens)
const BUILTIN_MODELS = {
  // OpenAI / Codex models
  'gpt-6.3-astra': {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  'gpt-6.2-astra': {
    input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }],
  },
  'gpt-6-astra': {
    input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 20, output: 75, cacheRead: 2, cacheWrite: 25 }],
  },
  'gpt-6.2-sol': {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  'gpt-6.1-sol': {
    input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 4, output: 15, cacheRead: 0.2, cacheWrite: 5 }],
  },
  'gpt-6-sol': {
    input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 4, output: 15, cacheRead: 0.4, cacheWrite: 5 }],
  },
  'gpt-6.1-terra': {
    input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 }],
  },
  'gpt-5.6-terra': {
    input: 2, output: 12, cacheRead: 0.2, cacheWrite: 2.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 5 }],
  },
  'gpt-6-luna': {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }],
  },
  'gpt-5.6-luna': {
    input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 0.4, output: 1.8, cacheRead: 0.04, cacheWrite: 0.5 }],
  },
  'gpt-5.6-sol': {
    input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }],
  },
  'gpt-5.6': {
    input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 }],
  },
  'gpt-5.5': {
    input: 5, output: 30, cacheRead: 0.5, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 10, output: 45, cacheRead: 1 }],
  },
  'gpt-5.4': {
    input: 2.5, output: 15, cacheRead: 0.25, contextWindow: 1_050_000, displayWindow: CODEX_DISPLAY_WINDOW,
    tiers: [{ size: 272_000, input: 5, output: 22.5, cacheRead: 0.5 }],
  },
  'gpt-5.3-codex': { input: 1.75, output: 14, cacheRead: 0.175, contextWindow: 400_000, displayWindow: CODEX_DISPLAY_WINDOW },
  'gpt-5.2': { input: 1.75, output: 14, cacheRead: 0.175, contextWindow: 400_000, displayWindow: CODEX_DISPLAY_WINDOW },
  'gpt-5.1': { input: 1.25, output: 10, cacheRead: 0.125, contextWindow: 400_000, displayWindow: CODEX_DISPLAY_WINDOW },
  'gpt-4.1': { input: 2, output: 8, cacheRead: 0.5, contextWindow: 1_047_576 },
  'gpt-4.1-mini': { input: 0.4, output: 1.6, cacheRead: 0.1, contextWindow: 1_047_576 },
  'gpt-4o': { input: 2.5, output: 10, cacheRead: 1.25, contextWindow: 128_000 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cacheRead: 0.075, contextWindow: 128_000 },
  'codex-auto-review': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, contextWindow: 200_000 },

  // Anthropic Claude models
  'claude-fable-5-2': { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10, cacheWrite1h: 16, contextWindow: 1_000_000 },
  'claude-fable-5-1': { input: 10, output: 50, cacheRead: 0.25, cacheWrite: 12.5, cacheWrite1h: 20, contextWindow: 1_000_000 },
  'claude-fable-5': { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5, cacheWrite1h: 20, contextWindow: 1_000_000 },
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5, cacheWrite1h: 8, contextWindow: 1_000_000 },
  'claude-opus-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 1_000_000 },
  'claude-opus-4-8': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 1_000_000 },
  'claude-opus-4-7': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 1_000_000 },
  'claude-opus-4-6': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 1_000_000 },
  'claude-opus-4-5': { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 200_000 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5, cacheWrite1h: 4, contextWindow: 1_000_000 },
  'claude-sonnet-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5, cacheWrite1h: 4, contextWindow: 1_000_000 },
  'claude-sonnet-4-6': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6, contextWindow: 1_000_000 },
  'claude-sonnet-4-5': { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6, contextWindow: 200_000 },
  'claude-haiku-5-5': {
    input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, cacheWrite1h: 0.2, contextWindow: 1_000_000,
    tiers: [{ size: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625, cacheWrite1h: 1 }],
  },
  'claude-haiku-4-5': { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, contextWindow: 200_000 },

  // Google Gemini / Antigravity models
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2, contextWindow: 1_048_576 },
  'gemini-4-argon': { input: 4, output: 20, cacheRead: 0.2, contextWindow: 1_048_576 },
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15, contextWindow: 1_048_576 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, contextWindow: 1_048_576 },
  'gemini-3.8-flash': { input: 1.5, output: 7.5, cacheRead: 0.15, contextWindow: 1_048_576 },
  'gemini-3.7-flash': { input: 1.5, output: 7.5, cacheRead: 0.15, contextWindow: 1_048_576 },
  'gemini-3.6-flash': { input: 1.5, output: 7.5, cacheRead: 0.15, contextWindow: 1_048_576 },
  'gemini-3.5-flash': { input: 1.5, output: 9, cacheRead: 0.15, contextWindow: 1_048_576 },
  'gemini-3.1-pro-preview': {
    input: 2, output: 12, cacheRead: 0.2, contextWindow: 1_048_576,
    tiers: [{ size: 200_000, input: 4, output: 18, cacheRead: 0.4 }],
  },
  'gemini-pro-latest': {
    input: 2, output: 12, cacheRead: 0.2, contextWindow: 1_048_576,
    tiers: [{ size: 200_000, input: 4, output: 18, cacheRead: 0.4 }],
  },
  'gemini-3-flash-preview': { input: 0.5, output: 3, cacheRead: 0.05, contextWindow: 1_048_576 },
  'gemini-3.1-flash-lite': { input: 0.25, output: 1.5, cacheRead: 0.025, contextWindow: 1_048_576 },

  // DeepSeek / xAI / Zhipu
  'deepseek-v4-pro': { input: 0.66, output: 1.98, cacheRead: 0.022, contextWindow: 1_048_576 },
  'deepseek-flash': { input: 0.15, output: 0.6, cacheRead: 0.003, contextWindow: 1_048_576 },
  'grok-4.20-reasoning': {
    input: 1.25, output: 2.5, cacheRead: 0.2, contextWindow: 2_000_000,
    tiers: [{ size: 200_000, input: 2.5, output: 5, cacheRead: 0.4 }],
  },
  'grok-4.20': {
    input: 1.25, output: 2.5, cacheRead: 0.2, contextWindow: 2_000_000,
    tiers: [{ size: 200_000, input: 2.5, output: 5, cacheRead: 0.4 }],
  },
  'glm-5.3-flash': { input: 0.08, output: 0.58, cacheRead: 0.016, contextWindow: 128_000 },
};

// Compatibility fallback patterns for legacy or family-level model names when absent from catalogs.
const LEGACY_FALLBACKS = [
  { match: /^(o3|o4-mini)/i, input: 2.0, output: 8.0, cacheRead: 0.5, contextWindow: 200_000 },
  { match: /codex/i, input: 2.0, output: 8.0, cacheRead: 0.5, contextWindow: 200_000, displayWindow: CODEX_DISPLAY_WINDOW },
  { match: /claude-opus/i, input: 5.0, output: 25.0, cacheRead: 0.5, cacheWrite: 6.25, cacheWrite1h: 10, contextWindow: 200_000 },
  { match: /claude-haiku/i, input: 1.0, output: 5.0, cacheRead: 0.1, cacheWrite: 1.25, cacheWrite1h: 2, contextWindow: 200_000 },
  { match: /claude-3-[57]-sonnet|claude-sonnet|claude/i, input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6, contextWindow: 200_000 },
  { match: /gemini-2\.5-pro|gemini-pro/i, input: 1.25, output: 10.0, cacheRead: 0.125, contextWindow: 1_048_576 },
  { match: /gemini.*flash/i, input: 0.35, output: 1.5, cacheRead: 0.035, contextWindow: 1_048_576 },
  { match: /gemini/i, input: 1.25, output: 5.0, cacheRead: 0.125, contextWindow: 1_048_576 },
  { match: /deepseek-r1|deepseek-reasoner/i, input: 0.55, output: 2.19, cacheRead: 0.14, contextWindow: 128_000 },
  { match: /deepseek-chat|deepseek/i, input: 0.27, output: 1.1, cacheRead: 0.07, contextWindow: 128_000 },
  { match: /grok/i, input: 3.0, output: 15.0, cacheRead: 0.75, contextWindow: 256_000 },
  { match: /qwen/i, input: 0.4, output: 1.2, cacheRead: 0.1, contextWindow: 131_072 },
];

function normalizeCandidateKey(model) {
  const raw = String(model ?? '').trim().toLowerCase();
  if (!raw) return '';
  // Strip provider prefix (e.g., openai/gpt-6.3-astra) and variant tag (@default / @20251001)
  const afterSlash = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  return afterSlash.split('@')[0];
}

function buildLookupCandidates(model) {
  const rawLower = String(model ?? '').trim().toLowerCase();
  if (!rawLower) return [];
  const base = normalizeCandidateKey(rawLower);
  const candidates = [];
  const push = (k) => {
    if (k && !candidates.includes(k)) candidates.push(k);
  };

  push(rawLower);
  push(base);
  if (MODEL_ALIASES[base]) push(MODEL_ALIASES[base]);

  let stripped = base;
  for (let pass = 0; pass < 3; pass++) {
    let changed = false;
    for (const suf of EFFORT_SUFFIXES) {
      if (stripped.endsWith(suf) && stripped.length > suf.length) {
        stripped = stripped.slice(0, -suf.length);
        push(stripped);
        if (MODEL_ALIASES[stripped]) push(MODEL_ALIASES[stripped]);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  // Strip trailing YYYYMMDD date snapshot suffix (e.g., claude-haiku-4-5-20251001)
  const noDate = stripped.replace(/-\d{8}$/, '');
  if (noDate !== stripped) {
    push(noDate);
    if (MODEL_ALIASES[noDate]) push(MODEL_ALIASES[noDate]);
  }
  return candidates;
}

function normalizeSpec(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input);
  const output = Number(raw.output);
  if (!Number.isFinite(input) && !Number.isFinite(output)) return null;
  const cacheRead = raw.cacheRead !== undefined ? Number(raw.cacheRead) : raw.cache_read !== undefined ? Number(raw.cache_read) : undefined;
  const cacheWrite = raw.cacheWrite !== undefined ? Number(raw.cacheWrite) : raw.cache_write !== undefined ? Number(raw.cache_write) : undefined;
  const cacheWrite1h = raw.cacheWrite1h !== undefined ? Number(raw.cacheWrite1h) : raw.cache_write_1h !== undefined ? Number(raw.cache_write_1h) : undefined;
  const tiers = Array.isArray(raw.tiers)
    ? raw.tiers
        .map((t) => {
          const size = Number(t?.size ?? t?.tier?.size ?? 0);
          if (!Number.isFinite(size) || size <= 0) return null;
          // Normalize thresholds like 272001 -> 272000 so strict `prompt > size` works uniformly.
          const normalizedSize = size % 1000 === 1 ? size - 1 : size;
          return {
            size: normalizedSize,
            input: Number.isFinite(Number(t.input)) ? Number(t.input) : undefined,
            output: Number.isFinite(Number(t.output)) ? Number(t.output) : undefined,
            cacheRead: Number.isFinite(Number(t.cacheRead ?? t.cache_read)) ? Number(t.cacheRead ?? t.cache_read) : undefined,
            cacheWrite: Number.isFinite(Number(t.cacheWrite ?? t.cache_write)) ? Number(t.cacheWrite ?? t.cache_write) : undefined,
            cacheWrite1h: Number.isFinite(Number(t.cacheWrite1h ?? t.cache_write_1h)) ? Number(t.cacheWrite1h ?? t.cache_write_1h) : undefined,
          };
        })
        .filter(Boolean)
        .sort((a, b) => a.size - b.size)
    : [];
  return {
    input: Number.isFinite(input) ? input : 0,
    output: Number.isFinite(output) ? output : 0,
    cacheRead: Number.isFinite(cacheRead) ? cacheRead : undefined,
    cacheWrite: Number.isFinite(cacheWrite) ? cacheWrite : undefined,
    cacheWrite1h: Number.isFinite(cacheWrite1h) ? cacheWrite1h : undefined,
    contextWindow: Number.isFinite(Number(raw.contextWindow)) && Number(raw.contextWindow) > 0 ? Number(raw.contextWindow) : null,
    displayWindow: Number.isFinite(Number(raw.displayWindow)) && Number(raw.displayWindow) > 0 ? Number(raw.displayWindow) : null,
    tiers,
  };
}

function lookupBuiltinSpec(candidates, model) {
  for (const k of candidates) {
    if (Object.hasOwn(BUILTIN_MODELS, k)) return normalizeSpec(BUILTIN_MODELS[k]);
  }
  const name = String(model ?? '').trim();
  for (const row of LEGACY_FALLBACKS) {
    if (row.match.test(name)) return normalizeSpec(row);
  }
  return null;
}

export function lookupModelSpec(model, { provider = '', catalog = null } = {}) {
  const candidates = buildLookupCandidates(model);
  if (!candidates.length) return null;

  const builtin = lookupBuiltinSpec(candidates, model);
  const provKey = String(provider ?? '').trim().toLowerCase();
  if (catalog && typeof catalog === 'object') {
    const byProv = catalog.byProvider;
    const byBare = catalog.byBare;
    let found = null;
    if (provKey && byProv && byProv[provKey]) {
      for (const k of candidates) {
        if (byProv[provKey][k]) {
          found = normalizeSpec(byProv[provKey][k]);
          break;
        }
      }
    }
    if (!found && byBare) {
      for (const k of candidates) {
        if (byBare[k]) {
          found = normalizeSpec(byBare[k]);
          break;
        }
      }
    }
    if (found) {
      // Preserve built-in displayWindow (e.g., 272K for Codex) when dynamic catalog only provides physical contextWindow.
      if (!found.displayWindow && builtin?.displayWindow) {
        found.displayWindow = builtin.displayWindow;
      }
      return found;
    }
  }

  return builtin;
}

export function serviceTierMultiplier(serviceTier) {
  const tier = String(serviceTier ?? '').trim().toLowerCase();
  if (tier === 'priority' || tier === 'fast') return 2.0;
  if (tier === 'flex' || tier === 'batch') return 0.5;
  return 1.0;
}

/**
 * Computes USD cost using multi-tier context rates, 5m/1h cache write pricing,
 * and service-tier multipliers. Returns null if the model is not priced.
 */
export function calculateTurnCost(model, usage, { serviceTier = '', provider = '', catalog = null } = {}) {
  const spec = lookupModelSpec(model, { provider, catalog });
  if (!spec || !usage) return null;

  const input = Number(usage.input) || 0;
  const output = Number(usage.output) || 0;
  const cacheRead = Number(usage.cacheRead) || 0;
  const cw5mRaw = Math.max(0, Number(usage.cacheWrite5m) || 0);
  const cw1hRaw = Math.max(0, Number(usage.cacheWrite1h) || 0);
  const cacheWrite = Math.max(Number(usage.cacheWrite) || 0, cw5mRaw + cw1hRaw);
  const totalPrompt = input + cacheRead + cacheWrite;

  let rIn = spec.input;
  let rOut = spec.output;
  let rCacheRead = spec.cacheRead;
  let rCacheWrite = spec.cacheWrite;
  let rCacheWrite1h = spec.cacheWrite1h;

  for (const tier of spec.tiers) {
    if (totalPrompt > tier.size) {
      if (tier.input !== undefined) rIn = tier.input;
      if (tier.output !== undefined) rOut = tier.output;
      if (tier.cacheRead !== undefined) rCacheRead = tier.cacheRead;
      if (tier.cacheWrite !== undefined) rCacheWrite = tier.cacheWrite;
      if (tier.cacheWrite1h !== undefined) rCacheWrite1h = tier.cacheWrite1h;
    }
  }

  const effCacheRead = rCacheRead !== undefined ? rCacheRead : rIn;
  const effCacheWrite5m = rCacheWrite !== undefined ? rCacheWrite : rIn;
  const effCacheWrite1h = rCacheWrite1h !== undefined ? rCacheWrite1h : rIn * 2;

  const cw1h = Math.min(cacheWrite, cw1hRaw);
  const cw5m = Math.max(0, cacheWrite - cw1h);

  const baseUsd =
    (input * rIn +
      output * rOut +
      cacheRead * effCacheRead +
      cw5m * effCacheWrite5m +
      cw1h * effCacheWrite1h) /
    1_000_000;
  const totalUsd = baseUsd * serviceTierMultiplier(serviceTier);
  return Number.isFinite(totalUsd) ? totalUsd : null;
}

// Keep backward-compatible alias for existing callers/tests.
export function estimateCostUsd(model, usage, options = {}) {
  return calculateTurnCost(model, usage, options);
}

/**
 * Infers the context window limit for a model, expanding dynamically if observed tokens exceed the nominal limit.
 */
export function getContextWindowLimit(model, usedTokens = 0, explicitLimit = null, { catalog = null } = {}) {
  if (Number.isFinite(explicitLimit) && explicitLimit > 0) {
    return Math.max(explicitLimit, usedTokens);
  }
  const spec = lookupModelSpec(model, { catalog });
  const base = spec?.displayWindow ?? spec?.contextWindow ?? 200_000;
  if (usedTokens <= base) return base;
  if (usedTokens <= 272_000) return 272_000;
  if (usedTokens <= 400_000) return 400_000;
  if (usedTokens <= 1_000_000) return 1_000_000;
  if (usedTokens <= 1_048_576) return 1_048_576;
  return Math.ceil(usedTokens / 100_000) * 100_000;
}
