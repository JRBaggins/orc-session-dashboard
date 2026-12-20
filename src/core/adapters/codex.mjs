// Codex rollout JSONL parser (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl).
// Pure module: zero Node built-ins.
import { estimateTextTokens, normalizeCodexInclusiveUsage } from '../tokens.mjs';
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
  parseLooseJson,
  parseTimestampMs,
  str,
} from './shared.mjs';

const CALL_TYPES = new Set(['function_call', 'custom_tool_call', 'local_shell_call']);
const OUTPUT_TYPES = new Set(['function_call_output', 'custom_tool_call_output', 'local_shell_call_output']);

function inferShellReadPath(args) {
  const cmd = str(args.cmd ?? args.command);
  if (!cmd) return '';
  const m = /(?:^|\s)(?:cat|head|tail|sed\s+-n\s+['"]?\d+,\d+p['"]?)\s+['"]?([^\s'"|;&>]+)['"]?/.exec(cmd);
  return m ? m[1] : '';
}

export function parseCodexTranscript(lines, { sessionId = '' } = {}) {
  let sid = sessionId;
  let cwd = '';
  let title = '';
  let modelProvider = '';
  let model = '';
  let effort = null;
  let contextWindowLimit = null;
  let roundNumber = 0;
  let lastTs = null;
  let turnStartTs = null;
  let lastPromptPreview = '';
  let lastTotalJson = '';
  let sawTokenUsageRecord = false;
  let pendingError = null;
  let lastAssistantPreview = '';

  const contextEvents = [];
  const turns = [];
  const openTools = new Map(); // call_id -> { name, args, path, category, startMs }
  const seenResponseIds = new Set();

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

  function recordTurn({ ts, usage, responseId = null, turnModel = '' }) {
    if (responseId && seenResponseIds.has(responseId)) return;
    if (responseId) seenResponseIds.add(responseId);
    const startGuess = turnStartTs ?? lastTs ?? ts;
    const durationMs = ts !== null && startGuess !== null && ts > startGuess ? ts - startGuess : null;
    turns.push({
      turnId: responseId || `codex:${turns.length + 1}`,
      turnIndex: turns.length + 1,
      eventCursor: cursor,
      shapeHash: null,
      timestampMs: ts ?? Date.now(),
      endTimestampMs: ts,
      model: turnModel || model || 'unknown',
      effort: effort || null,
      requestId: null,
      responseId: responseId || null,
      usage,
      durationMs,
      ttftMs: null,
      error: Boolean(pendingError),
      errorStatus: pendingError ? 0 : 200,
      errorMessage: pendingError,
      promptPreview: lastPromptPreview,
      replyPreview: lastAssistantPreview,
      roundNumber: Math.max(1, roundNumber),
    });
    pendingError = null;
    if (ts !== null) turnStartTs = ts;
  }

  for (const rawLine of lines) {
    const obj = typeof rawLine === 'string' ? parseJsonObject(rawLine) : rawLine;
    if (!obj) continue;
    const topType = str(obj.type);
    const payload = isObject(obj.payload) ? obj.payload : obj;
    const ts = parseTimestampMs(obj.timestamp) ?? lastTs;

    if (topType === 'session_meta') {
      if (!sid && str(payload.id || payload.session_id)) sid = str(payload.id || payload.session_id);
      if (str(payload.cwd)) cwd = str(payload.cwd);
      if (str(payload.model_provider)) modelProvider = str(payload.model_provider);
      if (Number.isFinite(Number(payload.context_window)) && Number(payload.context_window) > 0) {
        contextWindowLimit = Number(payload.context_window);
      } else if (Number.isFinite(Number(payload.model_context_window)) && Number(payload.model_context_window) > 0) {
        contextWindowLimit = Number(payload.model_context_window);
      }
      const baseInstr = payload.base_instructions;
      const baseText =
        typeof baseInstr === 'string'
          ? baseInstr
          : isObject(baseInstr) && typeof baseInstr.text === 'string'
            ? baseInstr.text
            : '';
      if (baseText.trim()) {
        pushContext({
          category: 'system',
          groupKey: 'system:codex-base',
          title: 'agent prompt',
          badge: 'system',
          timestampMs: ts,
          roleOrTool: 'system',
          meta: isObject(baseInstr) && baseInstr.provenance ? str(baseInstr.provenance) : 'base_instructions',
          error: false,
          content: baseText,
        });
      }
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (topType === 'turn_context') {
      if (str(payload.model)) model = str(payload.model);
      if (str(payload.cwd)) cwd = str(payload.cwd);
      if (str(payload.effort)) effort = str(payload.effort);
      if (ts !== null) {
        turnStartTs = ts;
        lastTs = ts;
      }
      continue;
    }

    if (topType === 'token_usage_record') {
      sawTokenUsageRecord = true;
      const rawUsage = isObject(payload.usage) ? payload.usage : null;
      if (rawUsage) {
        const usage = normalizeCodexInclusiveUsage(rawUsage);
        const turnModel = str(payload.model) || model;
        if (turnModel) model = turnModel;
        recordTurn({ ts, usage, responseId: str(payload.response_id) || null, turnModel });
      }
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (topType === 'event_msg') {
      const evType = str(payload.type);
      if (evType === 'token_count' && !sawTokenUsageRecord) {
        const info = isObject(payload.info) ? payload.info : {};
        const last = info.last_token_usage;
        if (isObject(last)) {
          const totalKey = isObject(info.total_token_usage) ? JSON.stringify(info.total_token_usage) : '';
          if (!totalKey || totalKey !== lastTotalJson) {
            lastTotalJson = totalKey;
            const usage = normalizeCodexInclusiveUsage(last);
            recordTurn({ ts, usage, responseId: str(payload.response_id) || null, turnModel: model });
          }
        }
      } else if (evType === 'error' || evType === 'stream_error') {
        const msg = clipPreview(str(payload.message || 'Codex stream error'), 300);
        pendingError = msg;
        turns.push({
          turnId: `codex-err:${turns.length + 1}`,
          turnIndex: turns.length + 1,
          eventCursor: cursor,
          shapeHash: null,
          timestampMs: ts ?? Date.now(),
          endTimestampMs: ts,
          model: model || 'unknown',
          effort: effort || null,
          requestId: null,
          responseId: null,
          usage: normalizeCodexInclusiveUsage({}),
          durationMs: null,
          ttftMs: null,
          error: true,
          errorStatus: 0,
          errorMessage: msg,
          promptPreview: lastPromptPreview,
          replyPreview: '',
          roundNumber: Math.max(1, roundNumber),
        });
        pendingError = null;
      }
      if (ts !== null) lastTs = ts;
      continue;
    }

    if (topType === 'response_item') {
      const pType = str(payload.type);
      if (pType === 'additional_tools') {
        const toolList = Array.isArray(payload.tools) ? payload.tools : [];
        for (const t of toolList) {
          if (!isObject(t)) continue;
          const tName = str(t.name) || 'tools';
          const content = JSON.stringify(t, null, 2);
          pushContext({
            category: 'tools',
            groupKey: `tooldef:${tName}`,
            title: tName,
            badge: 'tool',
            timestampMs: ts,
            roleOrTool: tName,
            meta: 'schema',
            error: false,
            content,
          });
        }
      } else if (CALL_TYPES.has(pType)) {
        const name = str(payload.name) || (pType === 'local_shell_call' ? 'shell' : 'tool');
        const args = parseLooseJson(payload.arguments ?? payload.action ?? payload.input);
        let path = extractTargetPath(args);
        if (!path && (name === 'exec_command' || name === 'shell' || name === 'exec')) {
          path = inferShellReadPath(args);
        }
        let category = 'tool_results';
        if (isSkillTool(name)) category = 'skills';
        else if (isFileReadTool(name) && path) category = classifyReadPath(path);
        else if (path && (classifyReadPath(path) === 'skills' || classifyReadPath(path) === 'memory')) {
          category = classifyReadPath(path);
        }
        const id = str(payload.call_id) || str(payload.id);
        if (id) openTools.set(id, { name, args, path, category, startMs: ts });
        lastAssistantPreview = clipPreview(`${name} ${path || str(args.cmd ?? args.command ?? '')}`, 120);
      } else if (OUTPUT_TYPES.has(pType)) {
        const id = str(payload.call_id) || str(payload.id);
        const open = openTools.get(id);
        openTools.delete(id);
        const toolName = open?.name ?? 'exec_command';
        const outputText =
          typeof payload.output === 'string'
            ? payload.output
            : contentToText(payload.output?.content ?? payload.output);
        const category = open?.category ?? 'tool_results';
        const path = open?.path ?? '';
        const base = path ? basenameOf(path) : '';
        const isErr = /exit(?:ed with)? code [1-9]/i.test(outputText.slice(0, 200));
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
          meta: path || (isErr ? 'non-zero exit' : ''),
          error: isErr,
          content: outputText || '[empty output]',
        });
      } else if (pType === 'reasoning') {
        const text = contentToText(payload.summary ?? payload.content ?? '');
        if (text.trim()) {
          pushContext({
            category: 'conversation',
            groupKey: `round:${Math.max(1, roundNumber)}`,
            title: `Round ${Math.max(1, roundNumber)}`,
            badge: 'turn',
            timestampMs: ts,
            roleOrTool: 'reasoning',
            meta: model || '',
            error: false,
            content: `[reasoning]\n${text}`,
          });
        }
      } else if (pType === 'message') {
        const role = str(payload.role);
        const full = contentToText(payload.content).trim();
        if (!full) continue;
        if (role === 'developer' || role === 'system') {
          pushContext({
            category: 'system',
            groupKey: `system:codex-${role}`,
            title: role === 'developer' ? 'developer instructions' : 'system prompt',
            badge: 'system',
            timestampMs: ts,
            roleOrTool: role,
            meta: '',
            error: false,
            content: full,
          });
        } else if (role === 'user') {
          if (full.startsWith('# AGENTS.md') || /<user_rules>|<instructions>/i.test(full.slice(0, 200))) {
            pushContext({
              category: 'memory',
              groupKey: 'memory:agents-md',
              title: 'AGENTS.md',
              badge: 'memory',
              timestampMs: ts,
              roleOrTool: 'memory',
              meta: 'instructions',
              error: false,
              content: full,
            });
          } else if (full.startsWith('<environment_context>') || full.startsWith('<permissions') || full.startsWith('<collaboration_mode>')) {
            const tag = /^<([a-zA-Z0-9_-]+)/.exec(full)?.[1] ?? 'context';
            pushContext({
              category: 'system',
              groupKey: `system:${tag}`,
              title: tag,
              badge: 'system',
              timestampMs: ts,
              roleOrTool: 'system',
              meta: '',
              error: false,
              content: full,
            });
          } else {
            roundNumber += 1;
            turnStartTs = ts;
            lastPromptPreview = clipPreview(full, 120);
            if (!title) title = clipPreview(full, 80);
            pushContext({
              category: 'conversation',
              groupKey: `round:${roundNumber}`,
              title: `Round ${roundNumber}`,
              badge: 'turn',
              timestampMs: ts,
              roleOrTool: 'user',
              meta: '',
              error: false,
              content: full,
            });
          }
        } else if (role === 'assistant') {
          lastAssistantPreview = clipPreview(full, 120);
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
            content: full,
          });
        }
      }
      if (ts !== null) lastTs = ts;
    }
  }

  return {
    agentKind: 'codex',
    sessionId: sid,
    cwd,
    title: title || 'Codex Session',
    modelProvider: modelProvider || 'openai',
    contextWindowLimit,
    costState: null,
    turns,
    contextEvents,
    shapes: {},
  };
}
