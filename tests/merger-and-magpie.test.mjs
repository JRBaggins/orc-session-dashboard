import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMergedSession } from '../src/core/merger.mjs';
import { parseCsvRows } from '../src/node/magpie-reader.mjs';

test('parses RFC-4180 CSV with quoted commas and escaped quotes', () => {
  const csv = [
    'time,model,error_message,status',
    '2026-12-20T01:00:00Z,gpt-6.3-astra,"API error, ""upstream busy"", retry later",503',
    '2026-12-20T01:01:00Z,gpt-6.3-astra,,200',
  ].join('\n');
  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].error_message, 'API error, "upstream busy", retry later');
  assert.equal(rows[0].status, '503');
  assert.equal(rows[1].status, '200');
});

test('merges Magpie rows, account labels, prediction rows, and errors with transcript turns', () => {
  const parsed = {
    agentKind: 'codex',
    modelProvider: 'openai',
    turns: [
      {
        turnId: 'resp_1',
        eventCursor: 2,
        timestampMs: Date.parse('2026-12-20T01:00:10Z'),
        model: 'gpt-6.3-astra',
        responseId: 'resp_1',
        usage: { input: 500, output: 100, cacheRead: 9500, cacheWrite: 0, reasoning: 20 },
        durationMs: 5000,
        ttftMs: null,
        error: false,
        promptPreview: 'Hello',
        roundNumber: 1,
      },
    ],
    contextEvents: [],
    shapes: {},
  };

  const magpieRows = [
    {
      route_id: 'r1',
      response_id: 'resp_1',
      time: '2026-12-20T01:00:10Z',
      requested_model: 'gpt-6.3-astra',
      served_model: 'gpt-6.3-astra',
      provider: 'codex',
      provider_account: 'alice@example.com',
      effort: 'high',
      input_tokens: '500',
      output_tokens: '100',
      cache_read_tokens: '9500',
      cache_write_tokens: '0',
      duration_ms: '6000',
      ttft_ms: '4000',
      cost_usd: '0.045',
      status: '200',
      error: false,
      kind: '',
    },
    {
      route_id: 'r2',
      time: '2026-12-20T01:00:20Z',
      requested_model: 'gpt-6.3-astra',
      served_model: 'gpt-6.3-astra',
      provider: 'codex',
      provider_account: 'alice@example.com',
      input_tokens: '100',
      output_tokens: '10',
      cache_read_tokens: '9900',
      duration_ms: '1000',
      ttft_ms: '800',
      cost_usd: '0.004',
      status: '200',
      error: false,
      kind: 'composer_predictions',
    },
    {
      route_id: 'r3',
      time: '2026-12-20T01:00:30Z',
      requested_model: 'gpt-6.3-astra',
      served_model: 'gpt-6.2-sol',
      swapped: true,
      provider: 'codex',
      provider_account: 'bob@example.com',
      input_tokens: '0',
      output_tokens: '0',
      cache_read_tokens: '0',
      duration_ms: '500',
      cost_usd: '0',
      status: '503',
      error: true,
      error_message: 'Rate limited',
    },
  ];

  const withPred = buildMergedSession({ parsed, magpieRows, includePredictions: true });
  assert.equal(withPred.turns.length, 3);
  assert.equal(withPred.kpis.requests, 3);
  assert.equal(withPred.kpis.errors, 1);
  assert.equal(withPred.kpis.predictions, 1);
  assert.equal(withPred.kpis.swapped, 1);
  assert.equal(withPred.models.length, 2);
  assert.equal(withPred.errors[0].message, 'Rate limited');
  assert.ok(Math.abs(withPred.turns[0].tps - 50) < 0.1);

  const withoutPred = buildMergedSession({ parsed, magpieRows, includePredictions: false });
  assert.equal(withoutPred.turns.length, 2);
  assert.equal(withoutPred.hiddenPredictionsCount, 1);
});

test('uses Claude cost-state, preserves null for unpriced models, and avoids stamping historical turns with activeAccounts', () => {
  const claudeParsed = {
    agentKind: 'claude',
    modelProvider: 'anthropic',
    costState: { totalCostUsd: 1.2345 },
    turns: [{
      turnId: 'r1',
      eventCursor: 0,
      timestampMs: 1000,
      model: 'custom-unpriced-model',
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 300, reasoning: 0 },
      error: false,
    }],
    contextEvents: [],
    shapes: {},
  };
  const withClaudeState = buildMergedSession({
    parsed: claudeParsed,
    activeAccounts: { claude: { user: 'live-user@example.com', plan: 'Max', active: true } },
  });
  assert.equal(withClaudeState.kpis.costUsd, 1.2345);
  assert.equal(withClaudeState.kpis.costSource, 'claude-cost-state');
  assert.equal(withClaudeState.kpis.totalTokens, 1500);
  assert.equal(withClaudeState.kpis.cacheWriteTokens, 300);
  assert.equal(withClaudeState.turns[0].accountSource, 'default');
  assert.equal(withClaudeState.activeAccountHint, 'live-user@example.com (Max)');

  const unpricedParsed = {
    agentKind: 'codex',
    modelProvider: 'openai',
    costState: null,
    turns: [{
      turnId: 'u1',
      eventCursor: 0,
      timestampMs: 1000,
      model: 'mystery-model-999',
      usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      error: false,
    }],
    contextEvents: [],
    shapes: {},
  };
  const unpricedMerged = buildMergedSession({
    parsed: unpricedParsed,
    activeAccounts: { codex: { user: 'current@example.com', plan: 'Pro', active: true } },
  });
  assert.equal(unpricedMerged.kpis.costUsd, null);
  assert.equal(unpricedMerged.kpis.costSource, 'unknown');
  assert.equal(unpricedMerged.kpis.unpricedCount, 1);
  assert.equal(unpricedMerged.models[0].costUsd, null);
  assert.equal(unpricedMerged.turns[0].account, "Codex's own sign-in");
});
