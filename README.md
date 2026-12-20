# orc-session-dashboard

An Orca plugin that brings rich session telemetry, per-turn routing and account visibility, multi-tier cost accounting, and an interactive Context Window inspector to the Orca sidebar and editor tabs.

## Preview

| Light Mode | Dark Mode |
| --- | --- |
| ![Session Dashboard in light mode](assets/screenshot-light.webp) | ![Session Dashboard in dark mode](assets/screenshot-dark.webp) |

## Features

1. **Session Overview KPIs & Model/Account Breakdown**
   - Total tokens (`input`, `output`, `cache read`, `cache write`), request count, failures and success rate, predictions and model swaps, traffic bytes, effective/catalog cost (with unpriced call counts), cache hit rate progress bar, output speed (TPS), and average TTFT.
   - Collapsible error banner linking straight to each failing turn.
   - Responsive per-model and per-account usage & speed table (compact sub-line on narrow sidebars with zero horizontal scrollbar; full 8-column table on wide views).
2. **Per-Turn ("Tune") List**
   - Chronological or newest-first scrollable list with search and `All / Chat / Errors` filters.
   - Shows requested and served models when swapped, prediction/error badges, account attribution (gateway ledger account, Orca pane mapping, or agent own sign-in), effort, duration, TTFT, tokens, cache hit rate, TPS, and cost.
3. **Interactive Context Window Inspector**
   - Displays routing summary bullets and proportional timing breakdown bar (first reasoning, pre-TTFT wait, streaming decode).
   - Visualizes all 7 canonical context categories (`System Prompt`, `Tools`, `Skills`, `Memory`, `Files`, `Tool Results`, `Conversation`) plus `Free Space` using a proportional Squarified Treemap (with Grid view toggle and `With free / Used only` toggle).
   - Clicking any individual treemap block, grid cell, or content list row opens a slide-over drawer containing the **full raw context content** with keyword search, collapsible entries, copy button, and byte-offset IPC pagination (`<= 650 KiB` per request, including single entries larger than the IPC cap). Clicking an aggregated "N more" tile filters the Contents list to that category so every contained item can be inspected.

## Pricing Model

Turn costs are computed in USD using the following precedence:

1. **Gateway Ledger Effective Price** (when recorded in local gateway telemetry).
2. **Claude Session `cost-state`** (when no ledger cost covers the session).
3. **Multi-Tier Catalog Engine** (`src/core/pricing.mjs` + dynamic local model catalog when present):
   - Resolves model aliases and strips provider prefixes (`openai/...`), variant tags (`@default`), and effort/mode suffixes (`-high`, `-medium`, `-thinking`, etc.).
   - Selects context-size pricing tiers when `totalPromptTokens > tier.size` (e.g., `> 272K` for GPT-5.6 / GPT-6.x, `> 200K` for Gemini Pro / Grok, `> 100K` for Haiku 5.5).
   - Splits prompt cache writes into 5-minute and 1-hour TTL buckets when reported.
   - Applies service-tier multipliers (`priority` / `fast`: `2.0x`, `flex` / `batch`: `0.5x`, `standard`: `1.0x`).
   - Returns `null` (`—`) with an explicit unpriced counter when a model is absent from all catalogs.

## Supported Data Sources

- **Local Gateway Telemetry (optional enrichment)**: Reads documented local CLI output and non-secret usage telemetry logs when installed. Never accesses undocumented local HTTP ports or credential/secret files.
- **Claude Code**: `~/.claude/projects/<slug>/<session>.jsonl`
- **Codex**: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`
- **Antigravity**: `~/Library/Application Support/orca/agy-sessions/*/brain/<id>/.system_generated/logs/transcript_full.jsonl`

## Development & Validation

```bash
orca plugin types .
orca plugin validate .
npm test
orca plugin dev load . --approve
```

## License

MIT
