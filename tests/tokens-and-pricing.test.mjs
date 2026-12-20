import assert from 'node:assert/strict';
import test from 'node:test';
import { estimateCostUsd, getContextWindowLimit } from '../src/core/pricing.mjs';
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

test('normalizes uncached usage (Magpie/Claude/Antigravity) without double-counting', () => {
  const u = normalizeUncachedUsage({ input: 500, output: 120, cacheRead: 9500, cacheWrite: 100, reasoning: 40 });
  assert.equal(u.input, 500);
  assert.equal(u.cacheRead, 9500);
  assert.equal(u.cacheWrite, 100);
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

test('estimates CJK and ASCII tokens and checks pricing/context window helpers', () => {
  const ascii = estimateTextTokens('hello world '.repeat(20));
  const cjk = estimateTextTokens('\u4f60\u597d\u4e16\u754c'.repeat(20));
  assert.ok(ascii > 40 && ascii < 90);
  assert.ok(cjk > 40 && cjk < 80);

  const usd = estimateCostUsd('gpt-6.3-astra', { input: 1000, output: 100, cacheRead: 90000, cacheWrite: 0 });
  assert.ok(usd !== null && usd > 0.02 && usd < 0.03);
  assert.equal(estimateCostUsd('unknown-xyz-model', { input: 100 }), null);

  assert.equal(getContextWindowLimit('gpt-6.3-astra', 92600), 272_000);
  assert.equal(getContextWindowLimit('gemini-pro-orchestrator', 50000), 1_048_576);
  assert.equal(healthStatusForRatio(0.4), 'healthy');
  assert.equal(healthStatusForRatio(0.7), 'warning');
  assert.equal(healthStatusForRatio(0.9), 'critical');
});
