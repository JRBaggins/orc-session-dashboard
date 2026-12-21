import assert from 'node:assert/strict';
import test from 'node:test';
import { calculateTurnCost, estimateCostUsd, getContextWindowLimit, serviceTierMultiplier } from '../src/core/pricing.mjs';
import { indexCatalogObject } from '../src/node/catalog-loader.mjs';
import {
  cacheHitRate,
  computeTimingMetrics,
  estimateTextTokens,
  healthStatusForRatio,
  normalizeCodexInclusiveUsage,
  normalizeUncachedUsage,
  totalAllTokens,
  totalPromptTokens,
} from '../src/core/tokens.mjs';

test('normalizes uncached usage without double-counting and tracks cache write TTL buckets', () => {
  const u = normalizeUncachedUsage({
    input: 500,
    output: 120,
    cacheRead: 9500,
    cacheWrite: 100,
    cacheWrite5m: 60,
    cacheWrite1h: 40,
    reasoning: 40,
  });
  assert.equal(u.input, 500);
  assert.equal(u.cacheRead, 9500);
  assert.equal(u.cacheWrite, 100);
  assert.equal(u.cacheWrite5m, 60);
  assert.equal(u.cacheWrite1h, 40);
  assert.equal(totalPromptTokens(u), 10100);
  assert.equal(totalAllTokens(u), 10220);
  assert.ok(Math.abs(cacheHitRate(u) - 9500 / 10100) < 1e-9);
});

test('normalizes Codex raw inclusive input_tokens correctly', () => {
  const u = normalizeCodexInclusiveUsage({
    input_tokens: 32661,
    cached_input_tokens: 23861,
    cache_write_input_tokens: 0,
    output_tokens: 587,
    reasoning_output_tokens: 238,
  });
  assert.equal(u.input, 8800);
  assert.equal(u.cacheRead, 23861);
  assert.equal(totalPromptTokens(u), 32661);
  assert.equal(totalAllTokens(u), 33248);
  assert.equal(u.reasoning, 238);
});

test('computes decodeMs and TPS preferring flowMs or durationMs - ttftMs', () => {
  const m1 = computeTimingMetrics({ durationMs: 11000, ttftMs: 10000, outputTokens: 39 });
  assert.equal(m1.decodeMs, 1000);
  assert.ok(Math.abs(m1.tps - 39) < 0.01);

  const m2 = computeTimingMetrics({ durationMs: 4000, ttftMs: 3750, flowMs: 500, outputTokens: 50 });
  assert.equal(m2.decodeMs, 500);
  assert.ok(Math.abs(m2.tps - 100) < 0.01);

  const m3 = computeTimingMetrics({ durationMs: 2000, ttftMs: 2000, outputTokens: 100 });
  assert.equal(m3.decodeMs, 2000);
  assert.ok(Math.abs(m3.tps - 50) < 0.01);
});

test('matches verified multi-tier official pricing to 6 decimal places', () => {
  const near = (a, b, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `expected ${a} ≈ ${b}`);

  near(calculateTurnCost('gpt-6.3-astra', { input: 340, output: 862, cacheRead: 66809 }), 0.063924);
  near(calculateTurnCost('gpt-6.1-terra', { input: 2292, output: 252, cacheRead: 111607 }), 0.009132);
  near(calculateTurnCost('claude-opus-5-5-high', { input: 457, output: 565, cacheRead: 402105 }), 0.093549);
  near(calculateTurnCost('gemini-pro-orchestrator', { input: 7701, output: 2592, cacheRead: 401886 }), 0.163021);
  near(calculateTurnCost('gemini-pro-orchestrator-neon', { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 }), 18.15);
  near(calculateTurnCost('gemini-pro-orchestrator-carbon', { input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000 }), 24.2);
  near(calculateTurnCost('gemini-flash-worker-agy', { input: 2417, output: 1204, cacheRead: 341084 }), 0.038237);

  // Service tier multipliers: priority/fast = 2.0x, flex/batch = 0.5x
  assert.equal(serviceTierMultiplier('priority'), 2.0);
  assert.equal(serviceTierMultiplier('fast'), 2.0);
  assert.equal(serviceTierMultiplier('flex'), 0.5);
  near(
    calculateTurnCost('gpt-6.2-sol', { input: 871, output: 212, cacheRead: 167808 }, { serviceTier: 'priority' }),
    0.041286
  );

  // Context size tier switching (> 272K doubles gpt-6.3-astra input & cacheRead and sets output to $60/1M)
  near(calculateTurnCost('gpt-6.3-astra', { input: 272001, output: 1000, cacheRead: 0 }), (272001 * 16 + 1000 * 60) / 1e6);

  // 5m vs 1h prompt cache write split
  near(
    calculateTurnCost('claude-sonnet-4-6', { input: 0, output: 0, cacheRead: 0, cacheWrite: 10000, cacheWrite1h: 4000 }),
    (6000 * 3.75 + 4000 * 6) / 1e6
  );

  // Dynamic catalog override + v2 nested text pricing + preserving built-in displayWindow
  const catalog = indexCatalogObject({
    custom: {
      models: {
        'custom-fast-model': {
          cost: { input: 2, output: 8, cache_read: 0.2, tiers: [{ input: 4, output: 16, tier: { type: 'context', size: 100000 } }] },
          limit: { context: 500000 },
        },
        'gpt-6.3-astra': {
          cost: { input: 8, output: 40, cache_read: 0.4, cache_write: 10 },
          limit: { context: 1050000 },
        },
        'jev-latest': {
          cost: { text: { input: { price: 0.042 }, output: { price: 0 } } },
          limit: { context: 64000 },
        },
      },
    },
  });
  near(calculateTurnCost('custom/custom-fast-model', { input: 1000, output: 500 }, { catalog }), 0.006);
  near(calculateTurnCost('custom/custom-fast-model', { input: 150000, output: 500 }, { catalog }), (150000 * 4 + 500 * 16) / 1e6);
  assert.equal(getContextWindowLimit('custom-fast-model', 10000, null, { catalog }), 500_000);
  // Codex 272K displayWindow preserved even when dynamic catalog reports 1.05M physical context.
  assert.equal(getContextWindowLimit('gpt-6.3-astra', 92600, null, { catalog }), 272_000);
  // v2 nested cost.text.input.price supported.
  near(calculateTurnCost('jev-latest', { input: 1_000_000, output: 0 }, { catalog }), 0.042);

  // Cache write TTL-only call (no aggregate cacheWrite field) still prices accurately.
  near(calculateTurnCost('claude-sonnet-4-6', { cacheWrite1h: 10000 }), (10000 * 6) / 1e6);
  near(calculateTurnCost('claude-sonnet-4-6', { cacheWrite5m: 4000, cacheWrite1h: 6000 }), (4000 * 3.75 + 6000 * 6) / 1e6);

  // Legacy model fallbacks still price when absent from dynamic catalog.
  for (const legacy of ['o3', 'o4-mini', 'gemini-2.5-pro', 'claude-3-5-sonnet', 'deepseek-chat', 'deepseek-r1', 'grok-4', 'qwen-2.5']) {
    assert.ok(calculateTurnCost(legacy, { input: 1000, output: 100 }) > 0, `expected legacy fallback price for ${legacy}`);
  }
});

test('estimates CJK and ASCII tokens and checks pricing/context window helpers', () => {
  const ascii = estimateTextTokens('hello world '.repeat(20));
  const cjk = estimateTextTokens('\u4f60\u597d\u4e16\u754c'.repeat(20));
  assert.ok(ascii > 40 && ascii < 90);
  assert.ok(cjk > 40 && cjk < 80);

  assert.equal(estimateCostUsd('unknown-xyz-model', { input: 100 }), null);
  assert.equal(getContextWindowLimit('gpt-6.3-astra', 92600), 272_000);
  assert.equal(getContextWindowLimit('gemini-pro-orchestrator', 50000), 1_048_576);
  assert.equal(healthStatusForRatio(0.4), 'healthy');
  assert.equal(healthStatusForRatio(0.7), 'warning');
  assert.equal(healthStatusForRatio(0.9), 'critical');
});
