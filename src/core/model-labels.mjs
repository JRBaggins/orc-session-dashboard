// Pure display helpers for friendly model names and subscription labels.
// Zero Node built-ins; safe for both worker and browser view modules.

const EXACT_MODEL_LABELS = {
  'gemini-pro-orchestrator-neon': 'gemini-Neon(Orchestrator)',
  'gemini-pro-orchestrator-carbon': 'gemini-Carbon(Orchestrator)',
  'gemini-pro-orchestrator': 'gemini-Carbon(Orchestrator)',
  'gemini-pro-orchestrator-helium': 'gemini-Helium(Orchestrator)',
  'gemini-pro-orchestrator-hydrogen': 'gemini-Hydrogen(Orchestrator)',
  'gemini-flash-worker-agy': 'gemini-Flash(Worker)',
};

const PLAN_LABELS = {
  prolite: 'Pro Lite',
  'pro-lite': 'Pro Lite',
  pro_lite: 'Pro Lite',
  pro: 'Pro',
  plus: 'Plus',
  max: 'Max',
  claude_max: 'Max',
  'claude-max': 'Max',
  team: 'Team',
  enterprise: 'Enterprise',
  free: 'Free',
};

function normalizeBareKey(rawModel) {
  const s = String(rawModel ?? '').trim().toLowerCase();
  if (!s) return '';
  const afterSlash = s.includes('/') ? s.slice(s.lastIndexOf('/') + 1) : s;
  return afterSlash.split('@')[0];
}

function capitalize(word) {
  const s = String(word ?? '');
  if (!s) return '';
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

export function formatModelDisplayName(rawModel, { catalog = null } = {}) {
  const trimmed = String(rawModel ?? '').trim();
  if (!trimmed) return 'unknown';

  const bare = normalizeBareKey(trimmed);
  if (Object.hasOwn(EXACT_MODEL_LABELS, bare)) {
    return EXACT_MODEL_LABELS[bare];
  }

  const orchMatch = /^gemini-pro-orchestrator-([a-z0-9]+)$/i.exec(bare);
  if (orchMatch) {
    return `gemini-${capitalize(orchMatch[1])}(Orchestrator)`;
  }
  if (/^gemini-flash-worker(?:-[a-z0-9]+)?$/i.test(bare)) {
    return 'gemini-Flash(Worker)';
  }

  const catalogName = lookupCatalogModelName(trimmed, { catalog });
  if (catalogName) return catalogName;
  return trimmed;
}

export function lookupCatalogModelName(rawModel, { catalog = null } = {}) {
  if (!catalog || typeof catalog !== 'object') return null;
  const trimmed = String(rawModel ?? '').trim().toLowerCase();
  if (!trimmed) return null;
  const bare = normalizeBareKey(trimmed);
  const entry = catalog.byBare?.[bare] || catalog.byBare?.[trimmed] || null;
  return entry?.displayName ? String(entry.displayName) : null;
}

export function formatSubscriptionLabel(bucket, plan = '', authMethod = '') {
  const rawBucket = String(bucket ?? '').trim();
  const b = rawBucket.toLowerCase();
  let base = rawBucket;
  if (b === 'agy' || b === 'antigravity') base = 'Antigravity';
  else if (b === 'codex' || b === 'openai') base = 'Codex';
  else if (b === 'claude' || b === 'anthropic' || b === 'claude-desktop' || b === 'claude-code') base = 'Claude';

  const rawPlan = String(plan ?? '').trim();
  const planKey = rawPlan.toLowerCase();
  const normalizedPlan = planKey ? PLAN_LABELS[planKey] || rawPlan : '';

  if (base === 'Antigravity' && !normalizedPlan) {
    const auth = String(authMethod ?? '').trim();
    if (auth && /workspace|enterprise|dasher/i.test(auth)) {
      return 'Antigravity · Workspace';
    }
    return 'Antigravity';
  }

  if (normalizedPlan) {
    return base ? `${base} · ${normalizedPlan}` : normalizedPlan;
  }
  return base || '';
}
