// Discovers local Claude Code, Codex, and Antigravity sessions for the focused Orca workspace,
// parses transcripts with mtime/size caching, and resolves safe non-secret pane account labels.
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, normalize, sep } from 'node:path';
import { parseAgyTranscript } from '../core/adapters/agy.mjs';
import { parseClaudeTranscript } from '../core/adapters/claude.mjs';
import { parseCodexTranscript } from '../core/adapters/codex.mjs';

const HEAD_BYTES = 256 * 1024;
const MAX_CACHED_PARSED = 12;
const MAX_CODEX_DAYS_LOOKBACK = 30;
const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;

export function resolveRoot(setting, fallback, home = homedir()) {
  let p = typeof setting === 'string' ? setting.trim() : '';
  if (!p || p.includes('\0')) return fallback;
  if (p === '~') p = home;
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(home, p.slice(2));
  return isAbsolute(p) ? normalize(p) : fallback;
}

export function expandTilde(filePath, home = homedir()) {
  const p = String(filePath ?? '').trim();
  if (!p) return '';
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

export function claudeProjectDirNames(cwd) {
  return [...new Set([cwd.replace(/[^A-Za-z0-9]/g, '-'), cwd.replace(/[\\/.:]/g, '-')])];
}

function sameOrInside(child, root) {
  if (!child || !root) return false;
  const a = String(child).replace(/[\\/]+$/, '');
  const b = String(root).replace(/[\\/]+$/, '');
  return a === b || a.startsWith(b + sep) || a.startsWith(`${b}/`);
}

function extractAgyCwdFromHead(rawHead) {
  const firstNl = rawHead.indexOf('\n');
  const firstLine = firstNl >= 0 ? rawHead.slice(0, firstNl) : rawHead;
  let text = rawHead;
  try {
    const obj = JSON.parse(firstLine);
    if (typeof obj?.content === 'string') text = obj.content;
  } catch {
    text = rawHead.replace(/\\n/g, '\n');
  }
  const activeMatch = /Active Workspaces:\s*\n(?:- ([^\n]+)\n)+/m.exec(text);
  if (activeMatch) {
    const items = activeMatch[0]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).trim())
      .filter((p) => p && !p.includes('/chat-scratch/'));
    if (items.length) return items[items.length - 1];
  }
  const cwdMatch = /Command Working Directory:\s*([^\n]+)/.exec(text);
  if (cwdMatch) return cwdMatch[1].trim();
  return '';
}

function extractAgyTitleFromHead(rawHead) {
  const firstNl = rawHead.indexOf('\n');
  const firstLine = firstNl >= 0 ? rawHead.slice(0, firstNl) : rawHead;
  let text = rawHead;
  try {
    const obj = JSON.parse(firstLine);
    if (typeof obj?.content === 'string') text = obj.content;
  } catch {
    text = rawHead.replace(/\\n/g, '\n');
  }
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(text);
  const raw = reqMatch ? reqMatch[1].replace(/\s+/g, ' ').trim() : '';
  return raw ? raw.slice(0, 72) : 'Antigravity Session';
}

async function readHead(filePath, bytes = HEAD_BYTES) {
  const handle = await open(filePath, 'r').catch(() => null);
  if (!handle) return '';
  try {
    const buf = Buffer.allocUnsafe(bytes);
    const { bytesRead } = await handle.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } finally {
    await handle.close();
  }
}

async function jsonlFilesIn(dir) {
  const names = await readdir(dir).catch(() => []);
  const out = [];
  for (const name of names) {
    if (!/\.jsonl$/i.test(name)) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile()) out.push({ file, name, size: info.size, mtimeMs: info.mtimeMs });
  }
  return out;
}

async function numericSubdirs(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && /^\d+$/.test(e.name)).map((e) => e.name);
}

async function readJsonlLines(filePath) {
  const info = await stat(filePath).catch(() => null);
  if (!info?.isFile()) return { lines: [], truncated: false };
  const handle = await open(filePath, 'r');
  try {
    const truncated = info.size > MAX_TRANSCRIPT_BYTES;
    const length = Math.min(info.size, MAX_TRANSCRIPT_BYTES);
    const startOffset = truncated ? info.size - MAX_TRANSCRIPT_BYTES : 0;
    const buf = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buf, 0, length, startOffset);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (startOffset > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return { lines: text.split('\n').filter((l) => l.trim()), truncated };
  } finally {
    await handle.close();
  }
}

async function isAllowedTranscriptPath(filePath, allowedRoots) {
  if (!filePath || !/\.jsonl$/i.test(filePath)) return false;
  const resolved = await realpath(filePath).catch(() => null);
  if (!resolved) return false;
  for (const root of allowedRoots) {
    if (!root) continue;
    const resolvedRoot = await realpath(root).catch(() => normalize(root));
    if (sameOrInside(resolved, resolvedRoot)) return resolved;
  }
  return false;
}

export function createSessionLocator({ home = homedir(), claudeDir = '', codexDir = '', agyDir = '' } = {}) {
  let claudeRoot = resolveRoot(claudeDir, join(home, '.claude'), home);
  let codexRoot = resolveRoot(codexDir, join(home, '.codex'), home);
  const agyRoot = resolveRoot(agyDir, join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'), home);
  const paneAccountsFile = join(home, 'Library', 'Application Support', 'orca', 'codex-pane-accounts.json');

  const parsedCache = new Map(); // filePath -> { mtimeMs, size, parsed }
  const codexHeadCache = new Map(); // filePath -> { cwd, id }
  const agyHeadCache = new Map(); // filePath -> { cwd, title }

  async function readCodexHead(filePath) {
    if (codexHeadCache.has(filePath)) return codexHeadCache.get(filePath);
    const head = await readHead(filePath);
    if (!head) return null;
    const firstNl = head.indexOf('\n');
    const line = firstNl >= 0 ? head.slice(0, firstNl) : head;
    try {
      const obj = JSON.parse(line);
      if (obj?.type === 'session_meta' && typeof obj.payload?.cwd === 'string') {
        const res = { cwd: obj.payload.cwd, id: String(obj.payload.id || obj.payload.session_id || '') };
        codexHeadCache.set(filePath, res);
        return res;
      }
    } catch {
      const cwdMatch = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(line);
      const idMatch = /"id":"([^"\\]+)"/.exec(line);
      if (cwdMatch) {
        try {
          const res = { cwd: JSON.parse(`"${cwdMatch[1]}"`), id: idMatch ? idMatch[1] : '' };
          codexHeadCache.set(filePath, res);
          return res;
        } catch {
          return null;
        }
      }
    }
    return null;
  }

  async function scanClaudeSessions(cwd) {
    if (!cwd) return [];
    const results = [];
    for (const dirName of claudeProjectDirNames(cwd)) {
      const dir = join(claudeRoot, 'projects', dirName);
      const files = await jsonlFilesIn(dir);
      for (const f of files) {
        results.push({
          id: f.name.replace(/\.jsonl$/i, ''),
          agent: 'claude',
          cwd,
          title: f.name.replace(/\.jsonl$/i, '').slice(0, 12),
          path: f.file,
          updatedAt: f.mtimeMs,
          cost: null,
          source: 'fs',
        });
      }
      if (results.length > 0) break;
    }
    return results;
  }

  async function scanCodexSessions(cwd) {
    const floorMs = Date.now() - MAX_CODEX_DAYS_LOOKBACK * 86_400_000;
    const floor = new Date(floorMs);
    const floorKey = floor.getFullYear() * 10000 + (floor.getMonth() + 1) * 100 + floor.getDate();
    const root = join(codexRoot, 'sessions');
    const allowedRoots = [root];
    const results = [];
    for (const y of await numericSubdirs(root)) {
      for (const m of await numericSubdirs(join(root, y))) {
        for (const d of await numericSubdirs(join(root, y, m))) {
          if (Number(y) * 10000 + Number(m) * 100 + Number(d) < floorKey) continue;
          const files = await jsonlFilesIn(join(root, y, m, d));
          for (const f of files) {
            // Check realpath allowlist BEFORE reading even the head bytes of any file/symlink.
            const allowedPath = await isAllowedTranscriptPath(f.file, allowedRoots);
            if (!allowedPath) continue;
            const head = await readCodexHead(allowedPath);
            if (!head) continue;
            if (cwd && !sameOrInside(head.cwd, cwd)) continue;
            results.push({
              id: head.id || f.name.replace(/\.jsonl$/i, ''),
              agent: 'codex',
              cwd: head.cwd,
              title: (head.id || f.name).slice(0, 18),
              path: allowedPath,
              updatedAt: f.mtimeMs,
              cost: null,
              source: 'fs',
            });
          }
        }
      }
    }
    return results;
  }

  async function scanAgySessions(cwd) {
    const runDirs = await readdir(agyRoot, { withFileTypes: true }).catch(() => []);
    const allowedRoots = [agyRoot];
    const results = [];
    for (const entry of runDirs) {
      if (!entry.isDirectory()) continue;
      const brainDir = join(agyRoot, entry.name, 'brain');
      const convDirs = await readdir(brainDir, { withFileTypes: true }).catch(() => []);
      for (const conv of convDirs) {
        if (!conv.isDirectory()) continue;
        const logsDir = join(brainDir, conv.name, '.system_generated', 'logs');
        const fullPath = join(logsDir, 'transcript_full.jsonl');
        const compactPath = join(logsDir, 'transcript.jsonl');
        let chosen = await isAllowedTranscriptPath(fullPath, allowedRoots);
        if (!chosen) chosen = await isAllowedTranscriptPath(compactPath, allowedRoots);
        if (!chosen) continue;
        const info = await stat(chosen).catch(() => null);
        if (!info?.isFile()) continue;

        let head = agyHeadCache.get(chosen);
        if (!head) {
          const text = await readHead(chosen, 128 * 1024);
          head = { cwd: extractAgyCwdFromHead(text), title: extractAgyTitleFromHead(text) };
          agyHeadCache.set(chosen, head);
        }
        if (cwd && head.cwd && !sameOrInside(head.cwd, cwd)) continue;
        if (cwd && !head.cwd) continue;

        results.push({
          id: conv.name,
          agent: 'agy',
          cwd: head.cwd,
          title: head.title || conv.name.slice(0, 12),
          path: chosen,
          updatedAt: info.mtimeMs,
          cost: null,
          source: 'fs',
        });
      }
    }
    return results;
  }

  /**
   * Reads non-secret pane account label mapping from Orca's codex-pane-accounts.json.
   * Resolves managed accountId entries against documented `orca account list` metadata when available.
   */
  async function readPaneAccountLabels(orcaAccounts = null) {
    try {
      const raw = await readFile(paneAccountsFile, 'utf8');
      const obj = JSON.parse(raw);
      const panes = obj && typeof obj.panes === 'object' ? obj.panes : {};
      const byId = orcaAccounts?.byAccountId && typeof orcaAccounts.byAccountId === 'object'
        ? orcaAccounts.byAccountId
        : {};
      const out = {};
      for (const [key, val] of Object.entries(panes)) {
        if (typeof val === 'string' && val.trim()) {
          out[key] = val.trim();
        } else if (val && typeof val === 'object') {
          const accountId = typeof val.accountId === 'string' ? val.accountId.trim() : '';
          const mapped = accountId ? byId[accountId] : null;
          const label = String(
            mapped?.email || mapped?.label || val.email || val.label || val.accountName || val.name || ''
          ).trim();
          if (label) out[key] = label;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  async function discoverSessions({ cwd = '', magpieSessions = [], liveAgents = [], hostSessions = [] } = {}) {
    const byId = new Map();
    const runningIds = new Set();
    const paneBySession = new Map();

    for (const a of liveAgents) {
      if (!a || typeof a !== 'object') continue;
      if (a.sessionId) {
        if (a.state === 'working' || a.state === 'blocked' || a.state === 'waiting') {
          runningIds.add(a.sessionId);
        }
        if (a.terminalId) paneBySession.set(a.sessionId, a.terminalId);
      }
    }

    function upsert(item) {
      if (!item || !item.id) return;
      const prev = byId.get(item.id);
      if (!prev) {
        byId.set(item.id, {
          id: item.id,
          agent: normalizeAgent(item.agent),
          cwd: item.cwd || '',
          title: item.title || item.id.slice(0, 12),
          path: item.path || '',
          updatedAt: Number(item.updatedAt) || 0,
          cost: Number.isFinite(Number(item.cost)) ? Number(item.cost) : null,
          running: runningIds.has(item.id) || item.running === true,
          terminalId: paneBySession.get(item.id) || null,
          source: item.source || 'fs',
          models: Array.isArray(item.models) ? item.models : [],
          matchesWorkspace: Boolean(cwd && item.cwd && sameOrInside(item.cwd, cwd)),
        });
        return;
      }
      prev.title = (prev.title && !prev.title.startsWith(prev.id.slice(0, 8))) ? prev.title : (item.title || prev.title);
      if (!prev.cwd && item.cwd) prev.cwd = item.cwd;
      if (!prev.path && item.path) prev.path = item.path;
      if (item.path && item.path.endsWith('transcript_full.jsonl')) prev.path = item.path;
      if ((Number(item.updatedAt) || 0) > prev.updatedAt) prev.updatedAt = Number(item.updatedAt) || prev.updatedAt;
      if (prev.cost === null && Number.isFinite(Number(item.cost))) prev.cost = Number(item.cost);
      if (item.running === true || runningIds.has(item.id)) prev.running = true;
      if (!prev.terminalId && paneBySession.has(item.id)) prev.terminalId = paneBySession.get(item.id);
      if (cwd && prev.cwd && sameOrInside(prev.cwd, cwd)) prev.matchesWorkspace = true;
    }

    // 1. Magpie sessions (confined via realpath allowlist to known agent session directories)
    const allowedRoots = [join(claudeRoot, 'projects'), join(codexRoot, 'sessions'), agyRoot];
    for (const ms of magpieSessions) {
      if (!ms || !ms.id) continue;
      const agent = normalizeAgent(ms.agent);
      if (agent !== 'claude' && agent !== 'codex' && agent !== 'agy') continue;
      const expanded = expandTilde(ms.path, home);
      let filePath = expanded;
      if (filePath.endsWith('/transcript.jsonl')) {
        const fullCandidate = filePath.replace(/\/transcript\.jsonl$/, '/transcript_full.jsonl');
        const fullAllowed = await isAllowedTranscriptPath(fullCandidate, allowedRoots);
        if (fullAllowed) filePath = fullAllowed;
      }
      const allowed = await isAllowedTranscriptPath(filePath, allowedRoots);
      if (!allowed) continue;
      const updatedAt = Date.parse(ms.last || ms.start || '') || 0;
      upsert({
        id: ms.id,
        agent,
        cwd: ms.cwd || '',
        title: ms.title || ms.id.slice(0, 12),
        path: allowed,
        updatedAt,
        cost: ms.cost,
        models: ms.models,
        source: 'magpie',
      });
    }

    // 2. Local filesystem scan (ensures sessions work even when Magpie is absent or behind)
    const [claudeList, codexList, agyList] = await Promise.all([
      scanClaudeSessions(cwd).catch(() => []),
      scanCodexSessions(cwd).catch(() => []),
      scanAgySessions(cwd).catch(() => []),
    ]);
    for (const item of [...claudeList, ...codexList, ...agyList]) upsert(item);

    // 3. Merge host running status / title hints
    for (const hs of hostSessions) {
      if (!hs?.sessionId) continue;
      const existing = byId.get(hs.sessionId);
      if (existing) {
        if (hs.running) existing.running = true;
        if (hs.title && existing.title.startsWith(existing.id.slice(0, 8))) existing.title = hs.title;
      }
    }

    const all = [...byId.values()];
    all.sort((a, b) => {
      if (a.matchesWorkspace !== b.matchesWorkspace) return a.matchesWorkspace ? -1 : 1;
      if (a.running !== b.running) return a.running ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });

    // Prefer workspace-matched sessions when picking default, but return up to 60 recent overall for the switcher
    return all.slice(0, 60);
  }

  async function parseSession(sessionMeta) {
    if (!sessionMeta?.path) return null;
    const allowedRoots = [join(claudeRoot, 'projects'), join(codexRoot, 'sessions'), agyRoot];
    const expanded = expandTilde(sessionMeta.path, home);
    const filePath = await isAllowedTranscriptPath(expanded, allowedRoots);
    if (!filePath) return null;
    const info = await stat(filePath).catch(() => null);
    if (!info?.isFile()) return null;

    const cached = parsedCache.get(filePath);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      // Refresh LRU position
      parsedCache.delete(filePath);
      parsedCache.set(filePath, cached);
      return cached.parsed;
    }

    const { lines, truncated } = await readJsonlLines(filePath);
    let parsed;
    if (sessionMeta.agent === 'claude') {
      parsed = parseClaudeTranscript(lines, { sessionId: sessionMeta.id });
    } else if (sessionMeta.agent === 'agy') {
      parsed = parseAgyTranscript(lines, { sessionId: sessionMeta.id, cwdHint: sessionMeta.cwd || '' });
    } else {
      parsed = parseCodexTranscript(lines, { sessionId: sessionMeta.id });
    }
    parsed.truncated = truncated;

    parsedCache.set(filePath, { mtimeMs: info.mtimeMs, size: info.size, parsed });
    while (parsedCache.size > MAX_CACHED_PARSED) {
      parsedCache.delete(parsedCache.keys().next().value);
    }
    return parsed;
  }

  return {
    setDirs({ claudeDir: nextClaude, codexDir: nextCodex } = {}) {
      if (nextClaude !== undefined) claudeRoot = resolveRoot(nextClaude, join(home, '.claude'), home);
      if (nextCodex !== undefined) codexRoot = resolveRoot(nextCodex, join(home, '.codex'), home);
    },
    discoverSessions,
    parseSession,
    readPaneAccountLabels,
  };
}

function normalizeAgent(raw) {
  const s = String(raw || '').toLowerCase();
  if (s.includes('claude')) return 'claude';
  if (s.includes('codex')) return 'codex';
  if (s.includes('agy') || s.includes('antigravity')) return 'agy';
  return s || 'codex';
}
