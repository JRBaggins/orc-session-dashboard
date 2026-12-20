// Claude Code transcript parser (~/.claude/projects/<slug>/<session>.jsonl).
// Pure module: zero Node built-ins.
import { estimateTextTokens, normalizeUncachedUsage } from '../tokens.mjs';
import {
  basenameOf,
  classifyReadPath,
  clipPreview,
  contentToText,
  extractTargetPath,
  isFileReadTool,
  isObject,
  isSkillTool,
  parseJsonObject,
  parseTimestampMs,
  str,
} from './shared.mjs';

export function parseClaudeTranscript(lines, { sessionId = '' } = {}) {
  let sid = sessionId;
  let cwd = '';
  let title = '';
  let currentModel = '';
  let roundNumber = 0;
  let lastTs = null;
  let lastUserTs = null;
  let lastPromptPreview = '';
  let latestShapeHash = null;
  let costState = null;

  const shapes = {};
  const contextEvents = [];
  const turns = [];
  const openTools = new Map(); // tool_use id -> { name, args, path, category, startMs }
  const seenUsageKeys = new Set();
  const pendingShapeByRequest = new Map(); // message/request id -> shapeHash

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

  function registerShape(obj) {
    const hash = str(obj.shapeHash);
    if (!hash || !isObject(obj.shape)) return;
    const systemEvents = [];
    const toolEvents = [];

    const sys = obj.shape.system;
    if (Array.isArray(sys)) {
      sys.forEach((block, i) => {
        const text = contentToText(block);
        if (!text.trim()) return;
        systemEvents.push({
          category: 'system',
          groupKey: `system:claude-${i}`,
          title: i === 0 ? 'agent prompt' : `system block #${i + 1}`,
          badge: 'system',
          timestampMs: parseTimestampMs(obj.timestamp),
          roleOrTool: 'system',
          meta: isObject(block) && block.cache_control ? 'cached' : '',
          error: false,
          tokens: estimateTextTokens(text),
          content: text,
        });
      });
    } else if (typeof sys === 'string' && sys.trim()) {
      systemEvents.push({
        category: 'system',
        groupKey: 'system:claude-0',
        title: 'agent prompt',
        badge: 'system',
        timestampMs: parseTimestampMs(obj.timestamp),
        roleOrTool: 'system',
        meta: '',
        error: false,
        tokens: estimateTextTokens(sys),
        content: sys,
      });
    }

    const tools = obj.shape.tools;
    if (Array.isArray(tools)) {
      for (const tool of tools) {
        if (!isObject(tool)) continue;
        const name = str(tool.name) || 'tool';
        const content = JSON.stringify(tool, null, 2);
        toolEvents.push({
          category: 'tools',
          groupKey: `tooldef:${name}`,
          title: name,
          badge: 'tool',
          timestampMs: parseTimestampMs(obj.timestamp),
          roleOrTool: name,
          meta: 'schema',
          error: false,
          tokens: estimateTextTokens(content),
          content,
        });
      }
    }

    shapes[hash] = { systemEvents, toolEvents };
    latestShapeHash = hash;
  }

  for (const rawLine of lines) {
    const obj = typeof rawLine === 'string' ? parseJsonObject(rawLine) : rawLine;
    if (!obj) continue;
    if (!sid && str(obj.sessionId)) sid = str(obj.sessionId);
    if (!cwd && str(obj.cwd)) cwd = str(obj.cwd);

    const ts = parseTimestampMs(obj.timestamp) ?? lastTs;
    const type = str(obj.type);

    if (type === 'api-request-shape') {
      registerShape(obj);
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (type === 'api-request') {
      if (str(obj.shapeHash)) latestShapeHash = str(obj.shapeHash);
      if (str(obj.id) && latestShapeHash) pendingShapeByRequest.set(str(obj.id), latestShapeHash);
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (type === 'cost-state') {
      costState = {
        totalCostUsd: Number.isFinite(Number(obj.totalCostUSD)) ? Number(obj.totalCostUSD) : null,
        totalApiDurationMs: Number.isFinite(Number(obj.totalAPIDuration)) ? Number(obj.totalAPIDuration) : null,
        totalToolDurationMs: Number.isFinite(Number(obj.totalToolDuration)) ? Number(obj.totalToolDuration) : null,
      };
      continue;
    }

    if (type === 'attachment') {
      const text = contentToText(obj.attachment ?? obj.content ?? obj);
      if (text.trim()) {
        const lower = text.toLowerCase();
        const isMemory = lower.includes('claude.md') || lower.includes('agents.md') || lower.includes('memory.md');
        const isSkill = lower.includes('skill.md') || lower.includes('<skills>');
        const category = isSkill ? 'skills' : isMemory ? 'memory' : 'files';
        pushContext({
          category,
          groupKey: `${category}:${str(obj.attachment?.type || obj.attachmentType || 'attachment')}`,
          title: str(obj.attachment?.path ? basenameOf(obj.attachment.path) : obj.attachment?.type || 'attachment'),
          badge: category === 'skills' ? 'skills' : category === 'memory' ? 'memory' : 'file',
          timestampMs: ts,
          roleOrTool: 'attachment',
          meta: '',
          error: false,
          content: text,
        });
      }
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (type === 'user') {
      const message = isObject(obj.message) ? obj.message : {};
      const content = message.content;
      const blocks = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
      const userTexts = [];

      for (const block of blocks) {
        if (isObject(block) && block.type === 'tool_result') {
          const id = str(block.tool_use_id);
          const open = openTools.get(id);
          openTools.delete(id);
          const resultText = contentToText(block.content);
          const isError = block.is_error === true;
          const toolName = open?.name ?? 'tool_result';
          const targetPath = open?.path ?? '';
          const category = open?.category ?? 'tool_results';
          const baseName = targetPath ? basenameOf(targetPath) : '';
          const groupKey =
            category === 'files' && targetPath
              ? `file:${targetPath}`
              : category === 'skills' && targetPath
                ? `skill:${targetPath}`
                : category === 'memory' && targetPath
                  ? `memory:${targetPath}`
                  : `toolres:${toolName}`;
          const itemTitle =
            (category === 'files' || category === 'skills' || category === 'memory') && baseName
              ? baseName
              : toolName;
          const badge =
            category === 'files' ? 'file' : category === 'skills' ? 'skills' : category === 'memory' ? 'memory' : 'result';

          pushContext({
            category,
            groupKey,
            title: itemTitle,
            badge,
            timestampMs: ts,
            roleOrTool: toolName,
            meta: targetPath || (isError ? 'error' : ''),
            error: isError,
            content: resultText || (isError ? '[tool error]' : '[empty result]'),
          });
        } else {
          const t = typeof block === 'string' ? block : contentToText(block);
          if (t.trim()) userTexts.push(t);
        }
      }

      const joinedUser = userTexts.join('\n').trim();
      if (joinedUser) {
        if (joinedUser.includes('<system-reminder>') && joinedUser.startsWith('<system-reminder>')) {
          pushContext({
            category: 'system',
            groupKey: 'system:reminder',
            title: 'system reminders',
            badge: 'system',
            timestampMs: ts,
            roleOrTool: 'system',
            meta: 'reminder',
            error: false,
            content: joinedUser,
          });
        } else if (obj.isMeta !== true) {
          roundNumber += 1;
          lastUserTs = ts;
          lastPromptPreview = clipPreview(joinedUser, 120);
          if (!title && !obj.isCompactSummary) {
            title = clipPreview(joinedUser, 80);
          }
          pushContext({
            category: 'conversation',
            groupKey: `round:${roundNumber}`,
            title: `Round ${roundNumber}`,
            badge: 'turn',
            timestampMs: ts,
            roleOrTool: 'user',
            meta: obj.isCompactSummary ? 'compact-summary' : '',
            error: false,
            content: joinedUser,
          });
        } else {
          pushContext({
            category: 'memory',
            groupKey: 'memory:meta',
            title: 'meta context',
            badge: 'memory',
            timestampMs: ts,
            roleOrTool: 'meta',
            meta: '',
            error: false,
            content: joinedUser,
          });
        }
      }
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (type === 'assistant') {
      const message = isObject(obj.message) ? obj.message : {};
      const model = str(message.model);
      const synthetic = model === '<synthetic>';
      if (model && !synthetic) currentModel = model;

      const blocks = Array.isArray(message.content) ? message.content : [];
      const assistantParts = [];
      for (const block of blocks) {
        if (!isObject(block)) continue;
        if (block.type === 'tool_use') {
          const id = str(block.id);
          const name = str(block.name) || 'tool';
          const input = isObject(block.input) ? block.input : {};
          const path = extractTargetPath(input);
          const category = isSkillTool(name)
            ? 'skills'
            : isFileReadTool(name)
              ? classifyReadPath(path)
              : 'tool_results';
          if (id) {
            openTools.set(id, { name, args: input, path, category, startMs: ts });
          }
          assistantParts.push(`[tool_use ${name}] ${JSON.stringify(input)}`);
        } else if (block.type === 'thinking' && typeof block.thinking === 'string') {
          assistantParts.push(`[thinking]\n${block.thinking}`);
        } else if (block.type === 'text' && typeof block.text === 'string') {
          assistantParts.push(block.text);
        }
      }

      const rawUsage = isObject(message.usage) ? message.usage : null;
      const isApiErr = obj.isApiErrorMessage === true || Boolean(obj.error);
      const msgId = str(message.id);
      const reqId = str(obj.requestId);
      const usageKey = msgId ? `${msgId}:${reqId}` : '';

      const shouldRecordTurn = (rawUsage && !synthetic && (!usageKey || !seenUsageKeys.has(usageKey))) || isApiErr;
      if (shouldRecordTurn) {
        if (usageKey) seenUsageKeys.add(usageKey);
        const usage = rawUsage
          ? normalizeUncachedUsage({
              input: rawUsage.input_tokens,
              output: rawUsage.output_tokens,
              cacheRead: rawUsage.cache_read_input_tokens,
              cacheWrite: rawUsage.cache_creation_input_tokens,
              cacheWrite5m: rawUsage.cache_creation?.ephemeral_5m_input_tokens ?? 0,
              cacheWrite1h: rawUsage.cache_creation?.ephemeral_1h_input_tokens ?? 0,
              reasoning: rawUsage.output_tokens_details?.thinking_tokens ?? 0,
            })
          : normalizeUncachedUsage();
        const serviceTier = rawUsage ? str(rawUsage.service_tier || rawUsage.speed || '') : '';
        const startGuess = lastUserTs ?? lastTs ?? ts;
        const durationMs = ts !== null && startGuess !== null && ts > startGuess ? ts - startGuess : null;
        const errorMessage = isApiErr
          ? clipPreview(str(obj.error?.message || obj.error || assistantParts.join(' ') || `API error ${obj.apiErrorStatus ?? ''}`), 300)
          : null;

        const shapeHash = (reqId && pendingShapeByRequest.get(reqId)) || latestShapeHash;
        turns.push({
          turnId: reqId || msgId || `claude:${turns.length + 1}`,
          turnIndex: turns.length + 1,
          eventCursor: cursor, // Prompt context strictly BEFORE this assistant response
          shapeHash: shapeHash || null,
          timestampMs: ts ?? Date.now(),
          endTimestampMs: ts,
          model: synthetic ? currentModel || 'unknown' : model || currentModel || 'unknown',
          effort: str(obj.perTurnEffort) || null,
          serviceTier: serviceTier || null,
          requestId: reqId || null,
          responseId: msgId || null,
          usage,
          durationMs,
          ttftMs: null,
          error: isApiErr,
          errorStatus: Number.isFinite(Number(obj.apiErrorStatus)) ? Number(obj.apiErrorStatus) : isApiErr ? 0 : 200,
          errorMessage,
          promptPreview: lastPromptPreview,
          replyPreview: clipPreview(assistantParts.join(' '), 120),
          roundNumber: Math.max(1, roundNumber),
        });
      }

      const joinedAssistant = assistantParts.join('\n').trim();
      if (joinedAssistant) {
        const rn = Math.max(1, roundNumber);
        pushContext({
          category: 'conversation',
          groupKey: `round:${rn}`,
          title: `Round ${rn}`,
          badge: 'turn',
          timestampMs: ts,
          roleOrTool: 'assistant',
          meta: model || '',
          error: isApiErr,
          content: joinedAssistant,
        });
      }
      if (ts !== null) {
        lastTs = ts;
        lastUserTs = ts;
      }
    }
  }

  return {
    agentKind: 'claude',
    sessionId: sid,
    cwd,
    title: title || 'Claude Session',
    modelProvider: 'anthropic',
    contextWindowLimit: null,
    costState,
    turns,
    contextEvents,
    shapes,
  };
}
