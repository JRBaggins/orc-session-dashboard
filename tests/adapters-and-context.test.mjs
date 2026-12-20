import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAgyTranscript } from '../src/core/adapters/agy.mjs';
import { parseClaudeTranscript } from '../src/core/adapters/claude.mjs';
import { parseCodexTranscript } from '../src/core/adapters/codex.mjs';
import { buildContextItemDetail, buildTurnContext, CONTEXT_CATEGORIES } from '../src/core/context-builder.mjs';

test('parses Claude transcript with api-request-shape, tools, files, skills, errors, and full content detail', () => {
  const lines = [
    {
      type: 'api-request-shape',
      sessionId: 'c1',
      shapeHash: 'h1',
      timestamp: '2026-12-20T01:00:00Z',
      shape: {
        system: [{ type: 'text', text: 'You are Claude Code.' }],
        tools: [{ name: 'Bash', description: 'Run bash', input_schema: { type: 'object' } }],
      },
    },
    {
      type: 'user',
      sessionId: 'c1',
      cwd: '/repo',
      timestamp: '2026-12-20T01:00:01Z',
      message: { content: 'Check skill and run command' },
    },
    {
      type: 'assistant',
      sessionId: 'c1',
      requestId: 'req-1',
      timestamp: '2026-12-20T01:00:05Z',
      message: {
        id: 'msg-1',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 1200, output_tokens: 150, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 },
        content: [
          { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/skills/demo/SKILL.md' } },
          { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'ls -la' } },
        ],
      },
    },
    {
      type: 'user',
      sessionId: 'c1',
      timestamp: '2026-12-20T01:00:06Z',
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 't1', content: '# Demo Skill Instructions\nDetails here.' },
          { type: 'tool_result', tool_use_id: 't2', content: 'exit error', is_error: true },
        ],
      },
    },
    {
      type: 'assistant',
      sessionId: 'c1',
      requestId: 'req-2',
      timestamp: '2026-12-20T01:00:10Z',
      message: {
        id: 'msg-2',
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 300, output_tokens: 90, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 },
        content: [{ type: 'text', text: 'Done checking.' }],
      },
    },
  ];

  const parsed = parseClaudeTranscript(lines);
  assert.equal(parsed.turns.length, 2);
  const ctx = buildTurnContext(parsed, parsed.turns[1]);
  assert.equal(ctx.usedTokens, 2300);
  const sumCats = ctx.categories.reduce((s, c) => s + c.tokens, 0);
  assert.equal(sumCats, 2300);

  const skillItem = ctx.items.find((i) => i.category === 'skills');
  assert.ok(skillItem);
  const detail = buildContextItemDetail(parsed, parsed.turns[1], skillItem.itemId);
  assert.ok(detail.entries[0].content.includes('# Demo Skill Instructions'));

  const bashItem = ctx.items.find((i) => i.category === 'tool_results' && i.title === 'Bash');
  assert.ok(bashItem);
  assert.equal(bashItem.errorCount, 1);
});

test('parses Codex transcript and reconciles inclusive input_tokens cleanly', () => {
  const lines = [
    {
      type: 'session_meta',
      timestamp: '2026-12-20T02:00:00Z',
      payload: { id: 'cx1', cwd: '/proj', model_provider: 'openai', base_instructions: { text: 'Base prompt text' } },
    },
    {
      type: 'response_item',
      timestamp: '2026-12-20T02:00:01Z',
      payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'exec', description: 'shell', tools: [] }] },
    },
    {
      type: 'turn_context',
      timestamp: '2026-12-20T02:00:01Z',
      payload: { model: 'gpt-6.3-astra', effort: 'high' },
    },
    {
      type: 'response_item',
      timestamp: '2026-12-20T02:00:02Z',
      payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run tests' }] },
    },
    {
      type: 'token_usage_record',
      timestamp: '2026-12-20T02:00:08Z',
      payload: {
        response_id: 'resp_1',
        model: 'gpt-6.3-astra',
        usage: { input_tokens: 10000, cached_input_tokens: 9200, cache_write_input_tokens: 0, output_tokens: 200, reasoning_output_tokens: 50 },
      },
    },
  ];
  const parsed = parseCodexTranscript(lines);
  assert.equal(parsed.turns.length, 1);
  assert.equal(parsed.turns[0].usage.input, 800);
  assert.equal(parsed.turns[0].usage.cacheRead, 9200);
  const ctx = buildTurnContext(parsed, parsed.turns[0]);
  assert.equal(ctx.usedTokens, 10000);
  assert.equal(ctx.maxTokens, 272_000);
  assert.ok(ctx.items.some((i) => i.category === 'system'));
  assert.ok(ctx.items.some((i) => i.category === 'tools'));
  assert.ok(ctx.items.some((i) => i.category === 'conversation'));
});

test('parses Antigravity transcript_full with harness baseline delta and paginates huge item entries', () => {
  const bigOutput = 'LOG_LINE_0123456789\n'.repeat(2500); // ~50 KB per call
  const lines = [
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      created_at: '2026-12-20T05:31:11Z',
      content: '<USER_REQUEST>\nInspect workspace\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nActive Workspaces:\n- /work/demo\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T05:31:12Z',
      model: 'gemini-pro-orchestrator',
      input_tokens: 20000,
      cache_read_tokens: 0,
      output_tokens: 150,
      thinking: 'Inspecting files',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'ls' } }],
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'GENERIC',
      exit_code: 0,
      created_at: '2026-12-20T05:31:14Z',
      content: bigOutput,
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T05:31:15Z',
      model: 'gemini-pro-orchestrator',
      input_tokens: 5000,
      cache_read_tokens: 20000,
      output_tokens: 80,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'pwd' } }],
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'GENERIC',
      exit_code: 0,
      created_at: '2026-12-20T05:31:16Z',
      content: bigOutput,
    },
    {
      step_index: 5,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      created_at: '2026-12-20T05:31:17Z',
      model: 'gemini-pro-orchestrator',
      input_tokens: 2000,
      cache_read_tokens: 25000,
      output_tokens: 40,
      content: 'All good.',
    },
  ];

  const parsed = parseAgyTranscript(lines, { sessionId: 'agy-1' });
  assert.equal(parsed.cwd, '/work/demo');
  assert.equal(parsed.turns.length, 3);
  const ctx = buildTurnContext(parsed, parsed.turns[2]);
  assert.equal(ctx.usedTokens, 27000);
  assert.ok(ctx.items.some((i) => i.itemId === 'system:harness-baseline'));

  const page1 = buildContextItemDetail(parsed, parsed.turns[2], 'toolres:run_command', { offset: 0, limitBytes: 60_000 });
  assert.equal(page1.entries.length, 1);
  assert.equal(page1.entries[0].truncated, false);
  assert.equal(page1.hasMore, true);
  const page2 = buildContextItemDetail(parsed, parsed.turns[2], 'toolres:run_command', { offset: page1.nextOffset, byteOffset: page1.nextByteOffset, limitBytes: 60_000 });
  assert.equal(page2.entries.length, 1);
  assert.equal(page2.entries[0].truncated, false);
  assert.equal(page2.hasMore, false);
});

test('paginates a single oversized JSON-escaped entry by byteOffset without losing content or exceeding cap', () => {
  // Quotes and backslashes inflate JSON.stringify output relative to raw UTF-8 length.
  const hugeContent = Array.from({ length: 1200 }, (_, i) => `row-${i}:"value\\with\\escapes"\n`).join('');
  const parsed = {
    agentKind: 'codex',
    turns: [{ turnId: 't1', eventCursor: 1, usage: { input: 5000, output: 100, cacheRead: 0, cacheWrite: 0 } }],
    contextEvents: [{
      cursor: 0,
      category: 'tool_results',
      groupKey: 'toolres:exec',
      title: 'exec'.repeat(120),
      badge: 'result',
      timestampMs: 1,
      roleOrTool: 'exec',
      meta: 'm'.repeat(1000),
      error: false,
      tokens: 4000,
      content: hugeContent,
    }],
    shapes: {},
  };

  const cap = 16 * 1024;
  let offset = 0;
  let byteOffset = 0;
  let rebuilt = '';
  let pages = 0;

  while (pages < 20) {
    pages += 1;
    const res = buildContextItemDetail(parsed, parsed.turns[0], 'toolres:exec', { offset, byteOffset, limitBytes: cap });
    assert.ok(res);
    assert.ok(Buffer.byteLength(JSON.stringify(res.entries[0]), 'utf8') <= cap);
    assert.ok(res.entries[0].title.length <= 256);
    assert.ok(res.entries[0].meta.length <= 512);
    rebuilt += res.entries[0].content;
    if (!res.hasMore) break;
    offset = res.nextOffset;
    byteOffset = res.nextByteOffset;
  }
  assert.ok(pages >= 2);
  assert.equal(rebuilt, hugeContent);
});

test('preserves itemId longer than 512 characters unmutated in buildTurnContext and buildContextItemDetail', () => {
  const longId = `file:/${'a'.repeat(700)}.txt`;
  const parsed = {
    agentKind: 'codex',
    turns: [{ turnId: 't-long', eventCursor: 1, usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 } }],
    contextEvents: [{
      cursor: 0,
      category: 'files',
      groupKey: longId,
      title: 'long.txt',
      badge: 'file',
      timestampMs: 1,
      roleOrTool: 'read_file',
      meta: '',
      error: false,
      tokens: 100,
      content: 'hello world',
    }],
    shapes: {},
  };
  const ctx = buildTurnContext(parsed, parsed.turns[0]);
  assert.equal(ctx.items[0].itemId, longId);
  const detail = buildContextItemDetail(parsed, parsed.turns[0], longId);
  assert.equal(detail.itemId, longId);
});

test('CONTEXT_CATEGORIES exposes exact reference light and dark colors', () => {
  const byId = Object.fromEntries(CONTEXT_CATEGORIES.map((c) => [c.id, c]));
  assert.equal(byId.system.color, '#7c3aed');
  assert.equal(byId.system.darkColor, '#a78bfa');
  assert.equal(byId.tools.color, '#0891b2');
  assert.equal(byId.tools.darkColor, '#22d3ee');
  assert.equal(byId.skills.color, '#64748b');
  assert.equal(byId.skills.darkColor, '#94a3b8');
  assert.equal(byId.memory.color, '#d97706');
  assert.equal(byId.memory.darkColor, '#fbbf24');
  assert.equal(byId.files.color, '#059669');
  assert.equal(byId.files.darkColor, '#34d399');
  assert.equal(byId.tool_results.color, '#ea580c');
  assert.equal(byId.tool_results.darkColor, '#fdba74');
  assert.equal(byId.conversation.color, '#2563eb');
  assert.equal(byId.conversation.darkColor, '#60a5fa');
});
