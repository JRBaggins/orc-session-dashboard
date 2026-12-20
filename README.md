# orc-session-dashboard

An Orca plugin that brings Magpie-style session telemetry, per-turn routing/account visibility, and an interactive Context Window inspector to the Orca sidebar and editor tabs.

## Features

1. **Session Overview KPIs & Model/Account Breakdown**
   - Total tokens (`input`, `output`, `cache read`), request count, failures and success rate, predictions and model swaps, total cost, cache hit rate with progress bar, output speed (TPS), and average TTFT.
   - Collapsible error banner linking straight to each failing turn.
   - Per-model and per-account usage & speed table.
2. **Per-Turn ("Tune") List**
   - Chronological or newest-first scrollable list with search and `All / Chat / Errors` filters.
   - Shows model, swapped/prediction/error badges, account attribution (e.g., Magpie `provider_account`, active `magpie accounts`, Orca pane mapping, or agent own sign-in), effort, duration, TTFT, tokens, cache hit rate, TPS, and cost.
3. **Interactive Context Window Inspector**
   - Displays routing summary bullets and millisecond timing breakdown bar (`TTFT`, first reasoning, streaming decode).
   - Visualizes all 7 canonical context categories (`System Prompt`, `Tools`, `Skills`, `Memory`, `Files`, `Tool Results`, `Conversation`) plus `Free Space` using a proportional Squarified Treemap (with Grid view toggle and `With free / Used only` toggle).
   - Clicking any individual treemap block, grid cell, or content list row opens a slide-over drawer containing the **full raw context content** with keyword search, collapsible entries, copy button, and byte-offset IPC pagination (`<= 650 KiB` per request, including single entries larger than the IPC cap). Clicking an aggregated "N more" tile filters the Contents list to that category so every contained item can be inspected.

## Supported Data Sources

- **Magpie (optional enrichment)**: Uses only documented Magpie CLI commands (`magpie sessions --json`, `magpie usage --csv --days 7`, `magpie accounts --json`) and non-secret telemetry logs (`~/.config/magpie/usage.jsonl`). Never accesses undocumented local HTTP ports or credential/secret files.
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

To inspect the rendered panel in Orca:

```bash
orca plugin shot orc-session-dashboard --width 480 --out .orca/shots/panel-narrow.png
orca plugin shot orc-session-dashboard --width 1080 --out .orca/shots/panel-wide.png
```

## License

MIT
