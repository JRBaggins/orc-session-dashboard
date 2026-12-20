// Antigravity transcript parser (transcript_full.jsonl / transcript.jsonl).
// Pure module: zero Node built-ins.
import { estimateTextTokens, normalizeUncachedUsage } from '../tokens.mjs';
import {
  basenameOf,
  classifyReadPath,
  clipPreview,
  extractTargetPath,
  isFileReadTool,
  isObject,
  parseJsonObject,
  parseLooseJson,
  parseTimestampMs,
  str,
  stripOuterQuotes,
} from './shared.mjs';

function extractWorkspaceFromText(text) {
  if (!text) return '';
  const m = /Active Workspaces:\s*\n(?:- ([^\n]+)\n)+/m.exec(text);
  if (m) {
    const lines = m[0]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).trim())
      .filter((p) => p && !p.includes('/chat-scratch/'));
    if (lines.length) return lines[lines.length - 1];
  }
  const cwdMatch = /Command Working Directory:\s*([^\n]+)/.exec(text);
  if (cwdMatch) return cwdMatch[1].trim();
  return '';
}

function parseAgyGenericTimestamps(content) {
  if (typeof content !== 'string') return { createdMs: null, completedMs: null };
  const c = /Created At:\s*([^\n]+)/.exec(content);
  const d = /Completed At:\s*([^\n]+)/.exec(content);
  return {
    createdMs: c ? parseTimestampMs(c[1].trim()) : null,
    completedMs: d ? parseTimestampMs(d[1].trim()) : null,
  };
}

function cleanUserRequest(content) {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(content);
  if (m) return m[1].trim();
  return content.trim();
}

export function parseAgyTranscript(lines, { sessionId = '', cwdHint = '' } = {}) {
  let sid = sessionId;
  let cwd = cwdHint;
  let title = '';
  let currentModel = '';
  let roundNumber = 0;
  let lastPromptPreview = '';
  let lastTurnStartMs = null;

  const contextEvents = [];
  const turns = [];
  const pendingToolCalls = []; // FIFO queue matching GENERIC responses from the preceding PLANNER_RESPONSE

  let cursor = 0;
  function pushContext(ev) {
    const tokens = estimateTextTokens(ev.content);
    contextEvents.push({
      cursor,
      category: ev.category,
      groupKey: ev.groupKey,
      title: ev.title,
      badge: ev.badge,
      timestampMs: ev.timestampMs ?? null,
      roleOrTool: ev.roleOrTool ?? '',
      meta: ev.meta ?? '',
      error: ev.error === true,
      tokens,
      content: ev.content,
    });
    cursor += 1;
  }

  const parsedLines = [];
  for (const rawLine of lines) {
    const obj = typeof rawLine === 'string' ? parseJsonObject(rawLine) : rawLine;
    if (obj) parsedLines.push(obj);
  }

  for (let i = 0; i < parsedLines.length; i++) {
    const obj = parsedLines[i];
    const type = str(obj.type);
    const ts = parseTimestampMs(obj.created_at);
    const content = typeof obj.content === 'string' ? obj.content : isObject(obj.content) ? JSON.stringify(obj.content, null, 2) : '';

    if (type === 'USER_INPUT') {
      if (!cwd) cwd = extractWorkspaceFromText(content);
      const req = cleanUserRequest(content);
      if (req) {
        roundNumber += 1;
        lastPromptPreview = clipPreview(req, 120);
        if (!title) title = clipPreview(req, 80);
        pushContext({
          category: 'conversation',
          groupKey: `round:${roundNumber}`,
          title: `Round ${roundNumber}`,
          badge: 'turn',
          timestampMs: ts,
          roleOrTool: 'user',
          meta: Array.isArray(obj.media) && obj.media.length ? `${obj.media.length} attachment(s)` : '',
          error: false,
          content: req,
        });
      }
      const metaMatch = /<ADDITIONAL_METADATA>\s*([\s\S]*?)\s*<\/ADDITIONAL_METADATA>/.exec(content);
      if (metaMatch) {
        pushContext({
          category: 'system',
          groupKey: 'system:metadata',
          title: 'additional metadata',
          badge: 'system',
          timestampMs: ts,
          roleOrTool: 'system',
          meta: '',
          error: false,
          content: metaMatch[1].trim(),
        });
      }
      lastTurnStartMs = ts;
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      if (content.trim()) {
        pushContext({
          category: 'system',
          groupKey: 'system:messages',
          title: 'system messages',
          badge: 'system',
          timestampMs: ts,
          roleOrTool: 'system',
          meta: str(obj.source || 'SYSTEM'),
          error: false,
          content,
        });
      }
      lastTurnStartMs = ts;
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      const model = str(obj.model) || currentModel;
      if (model) currentModel = model;

      const hasUsage =
        Number.isFinite(Number(obj.input_tokens)) ||
        Number.isFinite(Number(obj.output_tokens)) ||
        Number.isFinite(Number(obj.cache_read_tokens));

      const toolCalls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      const thinking = typeof obj.thinking === 'string' ? obj.thinking : '';

      // Estimate step end time from the first following response/step timestamp
      let endMs = null;
      if (i + 1 < parsedLines.length) {
        const next = parsedLines[i + 1];
        const nextGenTs = parseAgyGenericTimestamps(typeof next.content === 'string' ? next.content : '');
        endMs = nextGenTs.createdMs ?? parseTimestampMs(next.created_at);
      }
      const durationMs = ts !== null && endMs !== null && endMs > ts ? endMs - ts : null;

      if (hasUsage) {
        const usage = normalizeUncachedUsage({
          input: obj.input_tokens,
          output: obj.output_tokens,
          cacheRead: obj.cache_read_tokens,
          cacheWrite: 0,
          reasoning: 0,
        });
        const isErr = str(obj.status).toUpperCase() === 'ERROR' || str(obj.status).toUpperCase() === 'FAILED';
        turns.push({
          turnId: `agy:${obj.step_index ?? turns.length + 1}`,
          turnIndex: turns.length + 1,
          eventCursor: cursor, // Prompt context strictly BEFORE this planner response
          shapeHash: null,
          timestampMs: ts ?? lastTurnStartMs ?? Date.now(),
          endTimestampMs: endMs,
          model: model || 'gemini-pro-orchestrator',
          effort: null,
          requestId: null,
          responseId: `step:${obj.step_index ?? turns.length + 1}`,
          usage,
          durationMs,
          ttftMs: null,
          error: isErr,
          errorStatus: isErr ? 0 : 200,
          errorMessage: isErr ? clipPreview(content || 'Planner response error', 300) : null,
          promptPreview: lastPromptPreview,
          replyPreview: clipPreview(content || (toolCalls.length ? toolCalls.map((t) => str(t.name)).join(', ') : thinking), 120),
          roundNumber: Math.max(1, roundNumber),
        });
      }

      // Add planner response content/thinking/tool calls to the conversation round for subsequent turns
      const parts = [];
      if (thinking.trim()) parts.push(`[thinking]\n${thinking}`);
      if (content.trim()) parts.push(content);
      for (const tc of toolCalls) {
        const tName = str(tc.name) || 'tool';
        const args = parseLooseJson(tc.args);
        const rawPath = stripOuterQuotes(extractTargetPath(args));
        let category = 'tool_results';
        if (isFileReadTool(tName) && rawPath) category = classifyReadPath(rawPath);
        pendingToolCalls.push({ name: tName, args, path: rawPath, category, stepIndex: obj.step_index });
        parts.push(`[tool_call ${tName}] ${JSON.stringify(args)}`);
      }
      if (parts.length) {
        const rn = Math.max(1, roundNumber);
        pushContext({
          category: 'conversation',
          groupKey: `round:${rn}`,
          title: `Round ${rn}`,
          badge: 'turn',
          timestampMs: ts,
          roleOrTool: 'assistant',
          meta: model || '',
          error: false,
          content: parts.join('\n'),
        });
      }
      continue;
    }

    if (type === 'GENERIC' || obj.source === 'MODEL' || type === 'TOOL_RESPONSE') {
      const tc = pendingToolCalls.shift();
      const toolName = tc?.name ?? 'tool_result';
      const path = tc?.path ?? '';
      const category = tc?.category ?? 'tool_results';
      const base = path ? basenameOf(path) : '';
      const exitCode = obj.exit_code;
      const isErr = (typeof exitCode === 'number' && exitCode !== 0) || str(obj.status).toUpperCase() === 'ERROR';

      const groupKey =
        category === 'files' && path
          ? `file:${path}`
          : category === 'skills' && path
            ? `skill:${path}`
            : category === 'memory' && path
              ? `memory:${path}`
              : `toolres:${toolName}`;
      const itemTitle =
        (category === 'files' || category === 'skills' || category === 'memory') && base ? base : toolName;
      const badge =
        category === 'files' ? 'file' : category === 'skills' ? 'skills' : category === 'memory' ? 'memory' : 'result';

      pushContext({
        category,
        groupKey,
        title: itemTitle,
        badge,
        timestampMs: ts,
        roleOrTool: toolName,
        meta: path || (typeof exitCode === 'number' ? `exit ${exitCode}` : ''),
        error: isErr,
        content: content || (isErr ? '[tool error]' : '[empty output]'),
      });
    }
  }

  return {
    agentKind: 'agy',
    sessionId: sid,
    cwd,
    title: title || 'Antigravity Session',
    modelProvider: 'google',
    contextWindowLimit: 1_048_576,
    costState: null,
    turns,
    contextEvents,
    shapes: {},
  };
}
