// Reads signed-in host accounts exclusively via documented, non-secret sources:
// 1. `orca account list --json` (never touches vaults, tokens, or auth files)
// 2. Non-secret `oauthAccount.emailAddress` / `organizationType` in ~/.claude.json
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const ACCOUNTS_TTL_MS = 30_000;
const FAILURE_TTL_MS = 15_000;
const CLI_TIMEOUT_MS = 5_000;
const MAX_CLI_BUFFER = 4 * 1024 * 1024;

const DEFAULT_ORCA_BIN_CANDIDATES = [
  '/Applications/Orca.app/Contents/Resources/bin/orca',
  '/usr/local/bin/orca',
  '/opt/homebrew/bin/orca',
];

function cleanStr(val) {
  return typeof val === 'string' ? val.trim() : '';
}

export function resolveOrcaBin(configuredPath = '') {
  const trimmed = cleanStr(configuredPath);
  if (trimmed) {
    if (isAbsolute(trimmed) && existsSync(trimmed)) return trimmed;
    return null;
  }
  for (const candidate of DEFAULT_ORCA_BIN_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return 'orca';
}

export function parseOrcaAccountsJson(rawJson) {
  let obj = rawJson;
  if (typeof rawJson === 'string') {
    try {
      obj = JSON.parse(rawJson);
    } catch {
      return { byAgent: {}, byAccountId: {} };
    }
  }
  if (!obj || typeof obj !== 'object') {
    return { byAgent: {}, byAccountId: {} };
  }

  const root = obj.result && typeof obj.result === 'object' ? obj.result : obj;
  const rateLimits = root.rateLimits && typeof root.rateLimits === 'object' ? root.rateLimits : {};
  const byAgent = {};
  const byAccountId = {};

  function parseProvider(rawKey, targetKey) {
    const sec = root[rawKey];
    if (!sec || typeof sec !== 'object') return;
    const rawAccounts = Array.isArray(sec.accounts) ? sec.accounts : [];
    const accounts = [];
    for (const a of rawAccounts) {
      if (!a || typeof a !== 'object') continue;
      const id = cleanStr(a.id);
      const email = cleanStr(a.email);
      const label = cleanStr(a.label || a.name);
      const authMethod = cleanStr(a.authMethod);
      const workspaceLabel = cleanStr(a.workspaceLabel);
      const entry = { id, email, label, authMethod, workspaceLabel };
      accounts.push(entry);
      if (id) {
        byAccountId[id] = {
          agent: targetKey,
          email,
          label,
          authMethod,
          workspaceLabel,
        };
      }
    }

    const activeAccountId = cleanStr(sec.activeAccountId);
    const activeManaged = activeAccountId ? accounts.find((a) => a.id === activeAccountId) : null;
    const rlEmail = cleanStr(rateLimits[rawKey]?.usageMetadata?.account?.email);
    const currentEmail = cleanStr(sec.currentAccount?.email);
    const sysEmail = cleanStr(sec.systemDefault?.email);
    const firstEmail = accounts.find((a) => a.email)?.email || '';

    const email = activeManaged?.email || currentEmail || sysEmail || rlEmail || firstEmail || '';
    const authMethod =
      activeManaged?.authMethod || cleanStr(sec.currentAccount?.authMethod) || '';
    const workspaceLabel =
      activeManaged?.workspaceLabel || cleanStr(sec.systemDefault?.workspaceLabel) || '';

    if (email || accounts.length > 0 || activeAccountId) {
      byAgent[targetKey] = {
        email,
        accountId: activeAccountId || activeManaged?.id || '',
        authMethod,
        workspaceLabel,
        accounts,
      };
    }
  }

  parseProvider('antigravity', 'agy');
  parseProvider('codex', 'codex');
  parseProvider('claude', 'claude');

  return { byAgent, byAccountId };
}

async function readClaudeProfileAccount(home) {
  const filePath = join(home, '.claude.json');
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    const oa = parsed?.oauthAccount;
    if (!oa || typeof oa !== 'object') return null;
    const email = cleanStr(oa.emailAddress);
    if (!email) return null;
    const plan = cleanStr(oa.organizationType);
    return { email, plan };
  } catch {
    return null;
  }
}

export function createOrcaAccountReader({
  orcaBin = '',
  home = homedir(),
  now = () => Date.now(),
  execFileFn = execFileAsync,
} = {}) {
  let bin = resolveOrcaBin(orcaBin);
  let cache = {
    at: -Infinity,
    ttl: ACCOUNTS_TTL_MS,
    data: { byAgent: {}, byAccountId: {}, localProfiles: {} },
  };

  async function readAccounts({ force = false } = {}) {
    if (!force && now() - cache.at < cache.ttl) {
      return cache.data;
    }

    let parsed = { byAgent: {}, byAccountId: {} };
    let ok = false;
    if (bin) {
      try {
        const { stdout } = await execFileFn(bin, ['account', 'list', '--json'], {
          timeout: CLI_TIMEOUT_MS,
          maxBuffer: MAX_CLI_BUFFER,
          encoding: 'utf8',
        });
        parsed = parseOrcaAccountsJson(stdout);
        ok = true;
      } catch {
        ok = false;
      }
    }

    const claudeProfile = await readClaudeProfileAccount(home);
    const localProfiles = {};
    if (claudeProfile) {
      localProfiles.claude = claudeProfile;
    }

    const data = {
      byAgent: parsed.byAgent,
      byAccountId: parsed.byAccountId,
      localProfiles,
    };
    cache = {
      at: now(),
      ttl: ok ? ACCOUNTS_TTL_MS : FAILURE_TTL_MS,
      data,
    };
    return data;
  }

  return {
    setBinary(nextBin) {
      bin = resolveOrcaBin(nextBin);
      cache.at = -Infinity;
    },
    readAccounts,
  };
}
