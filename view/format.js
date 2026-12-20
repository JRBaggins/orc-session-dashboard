// Pure formatting and HTML-escaping helpers for view modules.
import { STRINGS } from './i18n.js';

export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

export function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000_000) return `${(v / 1_000_000_000).toFixed(2)}B`;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
  if (v >= 100_000) return `${(v / 1_000).toFixed(0)}K`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

export function fmtCount(n) {
  return Math.round(Number(n) || 0).toLocaleString();
}

export function fmtCost(usd) {
  const v = Number(usd);
  if (usd === null || usd === undefined || !Number.isFinite(v)) return '—';
  if (v === 0) return '$0.00';
  if (v >= 100) return `$${v.toFixed(1)}`;
  if (v >= 1) return `$${v.toFixed(2)}`;
  if (v >= 0.01) return `$${v.toFixed(3)}`;
  return `$${v.toFixed(4)}`;
}

export function fmtPct(ratio, digits = 2) {
  const v = Number(ratio);
  if (!Number.isFinite(v) || v <= 0) return '0%';
  const pct = Math.min(100, v * 100);
  if (digits === 0 || pct === 100) return `${Math.round(pct)}%`;
  return `${pct.toFixed(digits)}%`;
}

export function fmtDuration(ms, lang = 'en') {
  const v = Number(ms);
  if (!Number.isFinite(v) || v <= 0) return '—';
  const t = STRINGS[lang] || STRINGS.en;
  if (v < 1000) return t.unitMs(Math.round(v));
  if (v < 60_000) {
    const sec = v / 1000;
    return t.unitSec(sec >= 10 ? sec.toFixed(0) : sec.toFixed(1));
  }
  const min = Math.floor(v / 60_000);
  const rem = Math.round((v % 60_000) / 1000);
  return t.unitMinSec(min, rem);
}

export function fmtTps(tps, lang = 'en') {
  const v = Number(tps);
  if (!Number.isFinite(v) || v <= 0) return '—';
  const t = STRINGS[lang] || STRINGS.en;
  const num = v >= 100 ? Math.round(v) : v.toFixed(0);
  return `${num} ${t.tpsUnit}`;
}

export function fmtBytes(bytes) {
  const v = Number(bytes) || 0;
  if (v <= 0) return '0 B';
  if (v >= 1_073_741_824) return `${(v / 1_073_741_824).toFixed(1)} GB`;
  if (v >= 1_048_576) return `${(v / 1_048_576).toFixed(1)} MB`;
  if (v >= 1024) return `${(v / 1024).toFixed(1)} KB`;
  return `${Math.round(v)} B`;
}

export function fmtClock(tsMs) {
  const d = new Date(Number(tsMs) || 0);
  if (!Number.isFinite(d.getTime())) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function fmtDateTime(tsMs) {
  const d = new Date(Number(tsMs) || 0);
  if (!Number.isFinite(d.getTime())) return '—';
  const p = (x) => String(x).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function agentDisplayName(agent) {
  const s = String(agent || '').toLowerCase();
  if (s === 'claude') return 'Claude';
  if (s === 'codex') return 'Codex';
  if (s === 'agy' || s === 'antigravity') return 'Antigravity';
  return agent || 'Agent';
}
