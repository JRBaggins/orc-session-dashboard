// Pure helper utilities shared across transcript adapters (no Node built-ins).

export function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function str(value) {
  return typeof value === 'string' ? value : value === undefined || value === null ? '' : String(value);
}

export function parseJsonObject(line) {
  if (!line || typeof line !== 'string') return null;
  try {
    const obj = JSON.parse(line);
    return isObject(obj) ? obj : null;
  } catch {
    return null;
  }
}

export function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (typeof block === 'string') {
        parts.push(block);
      } else if (isObject(block)) {
        if (typeof block.text === 'string') parts.push(block.text);
        else if (typeof block.thinking === 'string') parts.push(block.thinking);
        else if (block.type === 'input_text' || block.type === 'output_text') {
          if (typeof block.text === 'string') parts.push(block.text);
        } else if (block.type === 'tool_result' && block.content !== undefined) {
          parts.push(contentToText(block.content));
        } else if (block.type === 'image' || block.type === 'input_image') {
          parts.push('[image]');
        } else {
          parts.push(JSON.stringify(block, null, 2));
        }
      }
    }
    return parts.filter(Boolean).join('\n');
  }
  if (isObject(content)) {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.output === 'string') return content.output;
    if (Array.isArray(content.content)) return contentToText(content.content);
    return JSON.stringify(content, null, 2);
  }
  return '';
}

export function clipPreview(text, maxLen = 140) {
  const cleaned = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxLen - 1))}…`;
}

export function basenameOf(filePath) {
  const s = String(filePath ?? '').trim();
  if (!s) return '';
  const clean = s.replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function extractTargetPath(args) {
  if (!isObject(args)) return '';
  for (const key of ['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath', 'filePath']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return '';
}

export function classifyReadPath(filePath) {
  const lower = String(filePath ?? '').replace(/\\/g, '/').toLowerCase();
  if (!lower) return 'files';
  if (lower.endsWith('/skill.md') || lower === 'skill.md' || /\/skills\/[^/]+\/skill\.md$/.test(lower)) {
    return 'skills';
  }
  const base = basenameOf(lower);
  if (base === 'claude.md' || base === 'agents.md' || base === 'memory.md' || base === 'observations.md' || lower.includes('/memory/')) {
    return 'memory';
  }
  return 'files';
}

export function isFileReadTool(toolName) {
  return /^(read|read_file|view_file|cat_file)$/i.test(String(toolName ?? '').trim());
}

export function isSkillTool(toolName) {
  return /^(skill|load_skill)$/i.test(String(toolName ?? '').trim());
}

export function parseLooseJson(raw) {
  if (isObject(raw)) return raw;
  if (typeof raw !== 'string') return {};
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed);
    return isObject(parsed) ? parsed : { raw: trimmed };
  } catch {
    return { raw: trimmed };
  }
}

export function stripOuterQuotes(value) {
  const s = String(value ?? '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    try {
      return JSON.parse(s);
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}
