// Model pricing (USD per 1M tokens) and context window limits.
// Prices are estimates used when Magpie cost data is unavailable for a turn.
export const PRICES_AS_OF = '2026-12';

const PRICE_TABLE = [
  // OpenAI / Codex models
  { match: /gpt-6\.3-astra/i, in: 2.5, out: 15.0, cacheRead: 0.25, cacheWrite: 0, contextWindow: 272_000 },
  { match: /gpt-6\.2-sol|gpt-6\.1-terra/i, in: 2.0, out: 12.0, cacheRead: 0.2, cacheWrite: 0, contextWindow: 272_000 },
  { match: /gpt-6-astra|gpt-6-luna/i, in: 2.0, out: 10.0, cacheRead: 0.2, cacheWrite: 0, contextWindow: 272_000 },
  { match: /gpt-5\.6-sol|gpt-5\.\d|gpt-5/i, in: 1.75, out: 10.0, cacheRead: 0.175, cacheWrite: 0, contextWindow: 272_000 },
  { match: /o3|o4-mini|codex/i, in: 2.0, out: 8.0, cacheRead: 0.5, cacheWrite: 0, contextWindow: 200_000 },

  // Anthropic Claude models
  { match: /claude-opus-5|claude-opus-4/i, in: 5.0, out: 25.0, cacheRead: 0.5, cacheWrite: 6.25, contextWindow: 200_000 },
  { match: /claude-sonnet-5|claude-sonnet-4|claude-3-7-sonnet|claude-3-5-sonnet/i, in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75, contextWindow: 200_000 },
  { match: /claude-haiku-4|claude-3-5-haiku/i, in: 1.0, out: 5.0, cacheRead: 0.1, cacheWrite: 1.25, contextWindow: 200_000 },
  { match: /claude/i, in: 3.0, out: 15.0, cacheRead: 0.3, cacheWrite: 3.75, contextWindow: 200_000 },

  // Google Gemini / Antigravity models
  { match: /gemini-pro-orchestrator|gemini-4-neon|gemini-4-carbon/i, in: 1.5, out: 6.0, cacheRead: 0.15, cacheWrite: 0, contextWindow: 1_048_576 },
  { match: /gemini-flash-worker-agy|gemini-4-hydrogen|flash/i, in: 0.35, out: 1.5, cacheRead: 0.035, cacheWrite: 0, contextWindow: 1_048_576 },
  { match: /gemini/i, in: 1.25, out: 5.0, cacheRead: 0.125, cacheWrite: 0, contextWindow: 1_048_576 },

  // DeepSeek / Grok / Qwen
  { match: /deepseek-v4-flash|deepseek-chat/i, in: 0.27, out: 1.1, cacheRead: 0.07, cacheWrite: 0, contextWindow: 128_000 },
  { match: /deepseek-r1|deepseek-reasoner|deepseek/i, in: 0.55, out: 2.19, cacheRead: 0.14, cacheWrite: 0, contextWindow: 128_000 },
  { match: /grok/i, in: 3.0, out: 15.0, cacheRead: 0.75, cacheWrite: 0, contextWindow: 256_000 },
  { match: /qwen/i, in: 0.4, out: 1.2, cacheRead: 0.1, cacheWrite: 0, contextWindow: 131_072 },
];

export function lookupModelSpec(model) {
  const name = String(model ?? '').trim();
  if (!name) return null;
  for (const row of PRICE_TABLE) {
    if (row.match.test(name)) return row;
  }
  return null;
}

/**
 * Computes estimated USD cost from normalized usage tokens (uncached input, cache read, cache write, output).
 * Returns null if the model is not in the pricing table.
 */
export function estimateCostUsd(model, usage) {
  const spec = lookupModelSpec(model);
  if (!spec || !usage) return null;
  const input = Number(usage.input) || 0;
  const output = Number(usage.output) || 0;
  const cacheRead = Number(usage.cacheRead) || 0;
  const cacheWrite = Number(usage.cacheWrite) || 0;
  const usd =
    (input * spec.in +
      output * spec.out +
      cacheRead * spec.cacheRead +
      cacheWrite * spec.cacheWrite) /
    1_000_000;
  return Number.isFinite(usd) ? usd : null;
}

/**
 * Infers the context window limit for a model, expanding dynamically if observed tokens exceed the nominal limit.
 */
export function getContextWindowLimit(model, usedTokens = 0, explicitLimit = null) {
  if (Number.isFinite(explicitLimit) && explicitLimit > 0) {
    return Math.max(explicitLimit, usedTokens);
  }
  const spec = lookupModelSpec(model);
  const base = spec?.contextWindow ?? 200_000;
  if (usedTokens <= base) return base;
  if (usedTokens <= 272_000) return 272_000;
  if (usedTokens <= 400_000) return 400_000;
  if (usedTokens <= 1_000_000) return 1_000_000;
  if (usedTokens <= 1_048_576) return 1_048_576;
  return Math.ceil(usedTokens / 100_000) * 100_000;
}
