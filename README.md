# orc-session-dashboard

**English** · [简体中文](README.zh-CN.md)

A real-time, read-only **Session Usage & Context Window Dashboard** for [Orca](https://orca.dev) — built so you can see where your AI tokens, money, cache hits, accounts, and context window space actually go.

![Session Dashboard cover preview](assets/cover.webp)

> **Privacy note:** Every screenshot in this README uses **100% synthetic demo data** (`alex@example.com`, `/workspace/open-relay`) — zero real personal accounts, emails, or session logs.

---

## What Is This? (In Plain English)

When you code with AI agents like **Claude Code**, **Codex**, or **Antigravity**, a single chat can quietly send millions of tokens across different models and subscription accounts. Normally, that feels like a black box.

**Session Dashboard** opens that box right inside Orca:

- **Live usage meter** — see total tokens, request count, errors, cache hit rate, output speed (tokens/sec), latency (TTFT), and estimated cost in USD.
- **Model & account transparency** — see readable model names (such as `gemini-Neon(Orchestrator)`, `gemini-Flash(Worker)`, `GPT-6.3 Astra`) paired with the signed-in email and subscription badge (e.g., `Antigravity` vs `Codex · Pro Lite`), even when one session mixes multiple subscriptions; custom providers reported by local gateway logs stay isolated under the provider name.
- **Context Window X-ray** — visualize what is filling the AI's memory (System Prompt, Tools, Skills, Memory, Files, Tool Results, Conversation, and Free Space) as a proportional color-coded treemap. Click any item block or row to read, search, and copy its raw text without fighting nested scrollbars (aggregated "N more" tiles filter that category; Free Space is decorative).

---

## Screenshots

### Full Dashboard (Light & Warm-Graphite Dark)

| Light Mode | Dark Mode |
| --- | --- |
| ![Session Dashboard in light mode](assets/screenshot-light.webp) | ![Session Dashboard in dark mode](assets/screenshot-dark.webp) |

### Context Inspector Drawer & Compact 480px Sidebar

| Single-Scroll Context Drawer (24-line soft fold) | 480px Right Sidebar (Simplified Chinese, Light & Dark) |
| --- | --- |
| ![Single-scroll context inspector drawer with 24-line soft fold and inline copy controls](assets/screenshot-drawer.webp) | ![Compact 480px sidebar panels in Simplified Chinese light and dark themes](assets/screenshot-zh.webp) |

### Living Context Treemap Loading State

![Side-by-side light and dark living context treemap loading animations](assets/screenshot-loader.webp)

---

## How to Use

### 1. Install & Open
- **From Orca Plugin Marketplace**: Search for **`Session Dashboard`** (`jrbaggins.orc-session-dashboard`) in Orca and install it.
- **From source (local development)**:
  ```bash
  orca plugin dev load . --approve
  ```
- Open the dashboard anytime by clicking the **Session** item in Orca's status bar, running **Session Dashboard: Toggle Right Sidebar**, or opening a `.sessiondash` tab for the wide split layout.

### 2. Three Everyday Workflows
1. **Check the big picture**: Read the 5-cell KPI strip at the top and the **Models & Accounts** table to spot slow models, expensive turns, cache misses, or failing requests.
2. **Trace any turn**: Select a row in the **Turns** list (search or filter by `All / Chat / Errors`) to see how it was routed, its timing breakdown (reasoning, wait, streaming output), and the context window view linked to that turn (estimated baseline where transcripts omit built-in prompts; unmatched gateway requests reuse the nearest turn).
3. **Inspect raw context contents**: Switch between **Treemap** and **Grid** views (or toggle **With free / Used only**), filter by category (the **Conversation** tab orders rounds newest-first with **Round 1 at the bottom**), and click any item tile or row to open the slide-over inspector drawer. Search inside content, expand long entries past the 24-line preview, or copy one entry or all loaded entries.

### 3. Plugin Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `language` | `auto` | UI language (`auto`, `zh-CN`, `en`). |
| `theme` | `auto` | Color theme (`auto`, `light`, `dark`). |
| `includePredictions` | `true` | Include or hide background composer prediction requests. |
| `pollIntervalSeconds` | `4` | Live refresh interval (`2`–`30` seconds). |
| `claudeDir` / `codexDir` | `""` | Custom folders for Claude Code or Codex logs (defaults to `~/.claude` / `~/.codex`). |

---

## How It Works & Technology (Simple Overview)

Everything runs **locally on your computer** in 4 simple steps — nothing is uploaded anywhere:

1. **Read local logs**: A lightweight background helper (Orca *trusted worker*) reads the session transcripts that Claude Code, Codex, and Antigravity already save on disk, plus non-secret account labels from `orca account list --json` (and optional local gateway usage logs if installed).
2. **Clean up & calculate**: Pure JavaScript modules normalize token counts (avoiding double-counted cache tokens), match friendly model names, and calculate cost using effective gateway prices, Claude's recorded session bill (when predictions are enabled and no ledger prices exist), or a multi-tier pricing catalog.
3. **Send safe slices to the UI**: Before sending data to the window, the worker rebuilds the 7-category Context Window breakdown and splits oversized text into safe chunks (`< 880 KiB` per message) so even huge logs never freeze Orca.
4. **Render smoothly with zero bloat**: The interface uses plain web standards — no heavy frameworks — keeping the dashboard open in one area and the slide-over reader drawer isolated in another, so 4-second live updates never jump your scroll position.

### Tech Stack at a Glance

| Piece | Technology | Why We Chose It |
| --- | --- | --- |
| Background worker | **Node.js (ES Modules)** | Built into Orca, zero install steps, strict read-only path checks. |
| Dashboard UI | **Vanilla HTML, CSS & JavaScript (ESM)** | Zero external dependencies, fast startup, easy to audit, custom Light/Dark palettes. |
| Visuals & Motion | **CSS Squarified Treemap & Keyframes** | Crisp at any zoom or DPI, supports `prefers-reduced-motion`, zero chart library bloat. |
| Tests & Checks | **Node `node:test` + `orca plugin` CLI** | 28 fast, hermetic automated tests plus manifest, security, and asset checks. |

> Want the full architecture diagram, pricing math, byte-offset pagination design, symlink security checks, and DOM performance details?
> Read the dedicated technical doc: **[Technical Architecture & Implementation Details](docs/ARCHITECTURE.md)** ([简体中文](docs/ARCHITECTURE.zh-CN.md)).

---

## Privacy & Supported Sources

- **100% local & read-only**: Never uploads session data, never modifies agent transcripts, and never reads API keys, OAuth tokens, keychains, or credential vaults.
- **Supported agents**: Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), and Antigravity (`agy-sessions`).

## Development

```bash
orca plugin types .
orca plugin validate .
orca plugin check .
npm test
```

## License

MIT
