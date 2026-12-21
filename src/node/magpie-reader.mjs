// Reads Magpie session, usage, routing, and account metadata exclusively through:
// 1. Documented Magpie CLI subcommands (`sessions --json`, `usage --csv`, `accounts --json`)
// 2. Non-secret request telemetry log (`~/.config/magpie/usage.jsonl`)
// Never probes undocumented local HTTP ports or reads credential/secret files.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const SESSIONS_TTL_MS = 4_000;
const USAGE_TTL_MS = 4_000;
const ACCOUNTS_TTL_MS = 30_000;
const CLI_TIMEOUT_MS = 8_000;
const MAX_CLI_BUFFER = 16 * 1024 * 1024;
const JSONL_TAIL_LIMIT_BYTES = 24 * 1024 * 1024;

const DEFAULT_BIN_CANDIDATES = [
  '/Applications/magpie.app/Contents/MacOS/magpie',
  '/usr/local/bin/magpie',
  '/opt/homebrew/bin/magpie',
];

/**
 * RFC-4180 CSV parser supporting quoted commas, doubled quotes, and embedded newlines.
 */
export function parseCsvRows(text) {
  if (!text || typeof text !== 'string') return [];
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i += 1;
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else if (ch === '\n') {
      row.push(field);
      field = '';
      if (row.length > 1 || row[0] !== '') rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    if (row.length > 1 || row[0] !== '') rows.push(row);
  }
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.trim());
  const out = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    if (cols.length === 1 && !cols[0].trim()) continue;
    const obj = {};
    for (let c = 0; c < header.length; c++) {
      obj[header[c]] = cols[c] ?? '';
    }
    out.push(obj);
  }
  return out;
}

export function resolveMagpieBin(configuredPath = '') {
  const trimmed = String(configuredPath ?? '').trim();
  if (trimmed) {
    if (isAbsolute(trimmed) && existsSync(trimmed)) return trimmed;
    return null;
  }
  for (const candidate of DEFAULT_BIN_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return 'magpie';
}

export function createMagpieReader({ home = homedir(), magpieBin = '', now = () => Date.now() } = {}) {
  const usageJsonlPath = join(home, '.config', 'magpie', 'usage.jsonl');

  let bin = resolveMagpieBin(magpieBin);
  let sessionsCache = { at: -Infinity, data: [] };
  let usageCache = { at: -Infinity, rows: [] };
  let accountsCache = { at: -Infinity, map: {} };
  let available = null;

  // Incremental reader state for ~/.config/magpie/usage.jsonl
  let jsonlOffset = 0;
  let jsonlTruncated = false;
  let jsonlByRouteId = new Map();
  let jsonlByResponseId = new Map();
  let jsonlBySession = new Map();
  let jsonlInitialized = false;

  async function runCli(args) {
    if (!bin) return null;
    try {
      const { stdout } = await execFileAsync(bin, args, {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: MAX_CLI_BUFFER,
        encoding: 'utf8',
      });
      available = true;
      return stdout;
    } catch {
      if (available === null) available = false;
      return null;
    }
  }

  async function refreshJsonlIndex() {
    const info = await stat(usageJsonlPath).catch(() => null);
    if (!info?.isFile()) return;
    if (info.size < jsonlOffset) {
      jsonlOffset = 0;
      jsonlByRouteId = new Map();
      jsonlByResponseId = new Map();
      jsonlBySession = new Map();
      jsonlInitialized = false;
    }
    if (jsonlInitialized && info.size === jsonlOffset) return;

    const startOffset =
      !jsonlInitialized && info.size > JSONL_TAIL_LIMIT_BYTES
        ? info.size - JSONL_TAIL_LIMIT_BYTES
        : jsonlOffset;
    const skippedHead = startOffset > 0 && !jsonlInitialized;
    if (skippedHead) jsonlTruncated = true;
    const length = info.size - startOffset;
    if (length <= 0) return;

    const handle = await open(usageJsonlPath, 'r').catch(() => null);
    if (!handle) return;
    try {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, startOffset);
      if (bytesRead <= 0) return;
      const slice = buf.subarray(0, bytesRead);
      const lastNewline = slice.lastIndexOf(0x0a);
      if (lastNewline < 0) return;
      let text = slice.subarray(0, lastNewline).toString('utf8');
      if (skippedHead) {
        const firstNl = text.indexOf('\n');
        text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        const entry = {
          route_id: obj.route_id ? String(obj.route_id) : '',
          response_id: obj.response_id ? String(obj.response_id) : '',
          session: obj.session ? String(obj.session) : '',
          native_session: obj.native_session ? String(obj.native_session) : '',
          time: obj.t || '',
          timeMs: Date.parse(obj.t || ''),
          agent: obj.agent || '',
          provider: obj.provider || '',
          host: obj.host || '',
          providerAccount: obj.providerAccount || '',
          model: obj.model || '',
          requested_model: obj.req || obj.model || '',
          served_model: obj.served || obj.model || '',
          effort: obj.effort || obj.asked_effort || '',
          input_tokens: Number(obj.in) || 0,
          output_tokens: Number(obj.out) || 0,
          cache_read_tokens: Number(obj.cache_read) || 0,
          cache_write_tokens: Number(obj.cache_write) || 0,
          cache_write_5m_tokens: Number(obj.cache_write_5m_tokens) || 0,
          cache_write_1h_tokens: Number(obj.cache_write_1h_tokens) || 0,
          service_tier: obj.tier_served || obj.tier_sent || obj.tier_asked || '',
          reasoning_tokens: Number(obj.reasoning) || 0,
          duration_ms: Number(obj.ms) || 0,
          ttft_ms: Number(obj.ttft_ms) || 0,
          first_text_ms: Number(obj.first_text_ms) || 0,
          first_reasoning_ms: Number(obj.first_reasoning_ms) || 0,
          flow_ms: Number(obj.flow_ms) || 0,
          status: Number(obj.status) || 0,
          error: Number(obj.status) >= 400 || Boolean(obj.error_message),
          error_message: obj.error_message || '',
          error_type: obj.error_type || '',
          endpoint: obj.ep || '',
          kind: obj.kind || '',
          up_bytes: Number(obj.up_bytes) || 0,
          down_bytes: Number(obj.down_bytes) || 0,
          ws: obj.ws === true,
          swapped: obj.swapped === true,
          cost_usd: obj.cost_usd ?? null,
        };
        if (entry.route_id) jsonlByRouteId.set(entry.route_id, entry);
        if (entry.response_id) jsonlByResponseId.set(entry.response_id, entry);
        for (const sid of new Set([entry.session, entry.native_session].filter(Boolean))) {
          let list = jsonlBySession.get(sid);
          if (!list) {
            list = [];
            jsonlBySession.set(sid, list);
          }
          list.push(entry);
        }
      }
      jsonlOffset = startOffset + lastNewline + 1;
      jsonlInitialized = true;
    } finally {
      await handle.close();
    }
  }

  async function listSessions({ force = false } = {}) {
    if (!force && now() - sessionsCache.at < SESSIONS_TTL_MS) return sessionsCache.data;
    // `magpie sessions --json` (without --days) returns the array of recent sessions.
    const stdout = await runCli(['sessions', '--json']);
    if (!stdout) return sessionsCache.data;
    try {
      const parsed = JSON.parse(stdout);
      const list = Array.isArray(parsed) ? parsed : [];
      sessionsCache = { at: now(), data: list };
      return list;
    } catch {
      return sessionsCache.data;
    }
  }

  async function readUsageCsv({ force = false } = {}) {
    if (!force && now() - usageCache.at < USAGE_TTL_MS) return usageCache.rows;
    const stdout = await runCli(['usage', '--csv', '--days', '7']);
    if (!stdout) return usageCache.rows;
    const rows = parseCsvRows(stdout);
    usageCache = { at: now(), rows };
    return rows;
  }

  async function readActiveAccounts({ force = false } = {}) {
    if (!force && now() - accountsCache.at < ACCOUNTS_TTL_MS) return accountsCache.map;
    const stdout = await runCli(['accounts', '--json']);
    if (!stdout) return accountsCache.map;
    try {
      const list = JSON.parse(stdout);
      const map = {};
      const all = [];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item || typeof item !== 'object') continue;
          const rawAgent = String(item.agent || '').toLowerCase();
          if (!rawAgent) continue;
          const normalized = rawAgent === 'antigravity' ? 'agy' : rawAgent;
          const entry = {
            agent: normalized,
            user: String(item.user || ''),
            plan: String(item.plan || ''),
            active: item.active === true,
            on: item.on !== false,
            lapsed: typeof item.lapsed === 'string' && item.lapsed ? item.lapsed : '',
          };
          all.push(entry);
          if (entry.active || !map[rawAgent]) {
            map[rawAgent] = entry;
          }
          if (normalized !== rawAgent && (entry.active || !map[normalized])) {
            map[normalized] = entry;
          }
        }
      }
      map._all = all;
      accountsCache = { at: now(), map };
      return map;
    } catch {
      return accountsCache.map;
    }
  }

  function enrichWithJsonl(row) {
    const rid = String(row.route_id || '').trim();
    const resp = String(row.response_id || '').trim();
    const extra = (rid && jsonlByRouteId.get(rid)) || (resp && jsonlByResponseId.get(resp)) || null;
    const timeMs = Date.parse(row.time || extra?.time || '');
    return {
      ...row,
      timeMs: Number.isFinite(timeMs) ? timeMs : extra?.timeMs ?? NaN,
      providerAccount: row.provider_account || extra?.providerAccount || '',
      session_account: row.session_account || '',
      session_provider: row.session_provider || '',
      session_official_login: row.session_official_login || '',
      provider_key_name: row.provider_key_name || '',
      flow_ms: extra?.flow_ms || 0,
      first_text_ms: extra?.first_text_ms || 0,
      first_reasoning_ms: extra?.first_reasoning_ms || 0,
      up_bytes: extra?.up_bytes || 0,
      down_bytes: extra?.down_bytes || 0,
      ws: extra?.ws === true,
      endpoint: row.endpoint || extra?.endpoint || '',
      cache_write_5m_tokens: row.cache_write_5m_tokens || extra?.cache_write_5m_tokens || 0,
      cache_write_1h_tokens: row.cache_write_1h_tokens || extra?.cache_write_1h_tokens || 0,
      service_tier: row.tier_served || row.tier_sent || row.tier_asked || extra?.service_tier || '',
      error: row.error === 'true' || row.error === true || extra?.error === true,
      error_message: row.error_message || extra?.error_message || '',
      error_type: row.error_type || extra?.error_type || '',
    };
  }

  async function usageForSession(sessionId, { force = false } = {}) {
    if (!sessionId) return [];
    const [csvRows] = await Promise.all([
      readUsageCsv({ force }),
      refreshJsonlIndex().catch(() => {}),
    ]);
    const matched = csvRows
      .filter((r) => r.session === sessionId)
      .map(enrichWithJsonl);

    if (matched.length > 0) {
      // Also append any JSONL rows for this session not present in the CSV window (e.g., > 7 days old)
      const seenKeys = new Set(matched.map((r) => r.route_id || r.response_id).filter(Boolean));
      for (const j of jsonlBySession.get(sessionId) || []) {
        const key = j.route_id || j.response_id;
        if (key && seenKeys.has(key)) continue;
        matched.push(j);
      }
      return matched;
    }

    return [...(jsonlBySession.get(sessionId) || [])];
  }

  return {
    setBinary(nextBin) {
      bin = resolveMagpieBin(nextBin);
      sessionsCache.at = -Infinity;
      usageCache.at = -Infinity;
      accountsCache.at = -Infinity;
    },
    isAvailable: () => available === true,
    isIndexTruncated: () => jsonlTruncated,
    listSessions,
    readUsageCsv,
    readActiveAccounts,
    usageForSession,
  };
}
