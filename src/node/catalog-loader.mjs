// Read-only loader for the local model pricing catalog (models.json / v2.json).
// Caches parsed rates in memory keyed by file mtimeMs and size; gracefully returns null if absent.
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const PROVIDER_PRIORITY = [
  'openai',
  'anthropic',
  'google',
  'google-vertex',
  'deepseek',
  'xai',
  'moonshotai',
  'alibaba-cn',
];

function normalizeBare(id) {
  const s = String(id ?? '').trim().toLowerCase();
  const afterSlash = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  return afterSlash.split('@')[0];
}

function extractEntry(modelObj) {
  const cost = modelObj?.cost;
  if (!cost || typeof cost !== 'object') return null;

  // Support both v1 flat cost ({ input, output, cache_read, ... }) and
  // v2 nested cost ({ text: { input: { price }, output: { price }, ... } }).
  const isV2 = cost.text && typeof cost.text === 'object';
  const input = Number(isV2 ? cost.text.input?.price : cost.input);
  const output = Number(isV2 ? cost.text.output?.price : cost.output);
  if (!Number.isFinite(input) && !Number.isFinite(output)) return null;

  const cacheReadRaw = isV2 ? cost.text.cache_read?.price : cost.cache_read;
  const cacheWriteRaw = isV2 ? cost.text.cache_write?.price : cost.cache_write;
  const cacheWrite1hRaw = isV2 ? cost.text.cache_write_1h?.price : cost.cache_write_1h;
  const lim = Number(modelObj?.limit?.context ?? modelObj?.context_window);
  const displayName = typeof modelObj?.name === 'string' && modelObj.name.trim() ? modelObj.name.trim() : null;
  return {
    input: Number.isFinite(input) ? input : 0,
    output: Number.isFinite(output) ? output : 0,
    cacheRead: cacheReadRaw !== undefined ? Number(cacheReadRaw) : undefined,
    cacheWrite: cacheWriteRaw !== undefined ? Number(cacheWriteRaw) : undefined,
    cacheWrite1h: cacheWrite1hRaw !== undefined ? Number(cacheWrite1hRaw) : undefined,
    tiers: Array.isArray(cost.tiers) ? cost.tiers : [],
    contextWindow: Number.isFinite(lim) && lim > 0 ? lim : null,
    displayName,
  };
}

export function indexCatalogObject(raw, target = { byProvider: {}, byBare: {} }) {
  if (!raw || typeof raw !== 'object') return target;
  const keys = Object.keys(raw);
  const ordered = [
    ...PROVIDER_PRIORITY.filter((p) => keys.includes(p)),
    ...keys.filter((p) => !PROVIDER_PRIORITY.includes(p)),
  ];

  for (const provId of ordered) {
    const prov = raw[provId];
    if (!prov || typeof prov !== 'object') continue;
    const models = prov.models;
    if (!models || typeof models !== 'object') continue;
    const pKey = provId.toLowerCase();
    if (!target.byProvider[pKey]) target.byProvider[pKey] = {};

    for (const [mid, mObj] of Object.entries(models)) {
      const entry = extractEntry(mObj);
      if (!entry) continue;
      const bare = normalizeBare(mid);
      if (!bare) continue;
      if (!target.byProvider[pKey][bare]) target.byProvider[pKey][bare] = entry;
      if (!target.byBare[bare]) target.byBare[bare] = entry;
      const rawKey = mid.toLowerCase();
      if (!target.byProvider[pKey][rawKey]) target.byProvider[pKey][rawKey] = entry;
    }
  }
  return target;
}

export function createCatalogLoader({ home = homedir(), catalogPaths = null } = {}) {
  const paths = catalogPaths || [
    join(home, '.cache', 'magpie', 'models.json'),
    join(home, '.cache', 'magpie', 'v2.json'),
  ];

  let cachedKey = '';
  let cachedCatalog = null;

  async function load() {
    const stats = [];
    for (const p of paths) {
      const info = await stat(p).catch(() => null);
      stats.push({ path: p, info: info?.isFile() ? info : null });
    }
    const key = stats.map((s) => (s.info ? `${s.path}:${s.info.mtimeMs}:${s.info.size}` : `${s.path}:missing`)).join('|');
    if (key === cachedKey) return cachedCatalog;

    let anyLoaded = false;
    const catalog = { byProvider: {}, byBare: {} };
    for (const s of stats) {
      if (!s.info) continue;
      try {
        const text = await readFile(s.path, 'utf8');
        const json = JSON.parse(text);
        indexCatalogObject(json, catalog);
        anyLoaded = true;
      } catch {
        // ignore unreadable or malformed catalog files
      }
    }

    cachedKey = key;
    cachedCatalog = anyLoaded ? catalog : null;
    return cachedCatalog;
  }

  return { load };
}
