# Technical Architecture & Implementation Details

**English** · [简体中文](ARCHITECTURE.zh-CN.md) | [← Back to README](../README.md)

This document explains how `orc-session-dashboard` collects local session telemetry, computes token metrics and multi-tier pricing, reconstructs each turn's Context Window safely under Orca's IPC limits, and renders a fast, zero-dependency UI.

---

## 1. High-Level Architecture & Process Boundary

Orca runs the plugin across two isolated surfaces:

- **Host Webview (`view/*`)**: Renders the right-sidebar panel (`view/index.html`) and full editor tab (`view/editor.html`). It cannot touch the filesystem or spawn processes; it communicates strictly through Orca's typed IPC bridge (`window.orca.plugin.request`).
- **Trusted Worker (`src/worker.mjs`)**: Runs in a separate Node.js host process with read-only access to local agent transcripts, documented CLI account commands, and optional local gateway telemetry logs.

```mermaid
flowchart TD
    subgraph UI["Host Webview (Zero External Dependencies)"]
        APP["#app — Dashboard, Models, Turns & Treemap"]
        DRAWER["#drawer-root — Isolated Context Inspector Drawer"]
        LOADER["view/loader.js — Living Treemap Loader"]
    end

    subgraph IPC["Orca Panel IPC (Strict < 880 KiB per response)"]
        R1["dashboard.snapshot"]
        R2["dashboard.turnContext"]
        R3["dashboard.contextItem"]
    end

    subgraph WORKER["Trusted Worker (src/worker.mjs)"]
        LOC["Session Locator & Path Allowlist"]
        ACC["Host Account & Catalog Readers"]
        PAR["Transcript Parsers (Claude / Codex / Antigravity)"]
        MRG["Merger, Model Labels & Multi-Tier Pricing"]
        CTX["Context Builder & Byte-Offset Paginator"]
    end

    APP --> R1
    APP --> R2
    DRAWER --> R3
    APP -.-> LOADER

    R1 --> LOC
    R1 --> ACC
    LOC --> PAR
    PAR --> MRG
    ACC --> MRG
    R2 --> CTX
    R3 --> CTX
```

### Module Map

| Layer | Path | Responsibility |
| --- | --- | --- |
| Entry | `src/worker.mjs` | Registers IPC handlers, enforces the `880 KiB` IPC ceiling, updates the status bar item, and throttles `dashboard.changed` events. |
| Core (pure ESM) | `src/core/adapters/` | Pure transcript parsers for Claude Code, Codex, and Antigravity (`shared.mjs`, `claude.mjs`, `codex.mjs`, `agy.mjs`). |
| Core (pure ESM) | `src/core/tokens.mjs` | Token normalization, Codex inclusive-input de-duplication, cache hit ratio, timing math (`decodeMs`, `tps`), and text token estimation. |
| Core (pure ESM) | `src/core/pricing.mjs` | Multi-tier pricing engine with alias resolution, effort/mode suffix stripping, context-size tiers, 5m/1h cache write split, and service-tier multipliers. |
| Core (pure ESM) | `src/core/model-labels.mjs` | Friendly model labels (e.g., `gemini-Neon(Orchestrator)`) and normalized subscription badges (`Antigravity`, `Codex · Pro Lite`, `Claude · Max`). |
| Core (pure ESM) | `src/core/merger.mjs` | Reconciles transcript turns with optional gateway records, attributes accounts per subscription bucket, and aggregates KPIs, models, and errors. |
| Core (pure ESM) | `src/core/context-builder.mjs` | Reconstructs the 7-category Context Window using event cursors, harness baseline delta estimation, largest-remainder scaling, and byte-offset item pagination. |
| Host I/O | `src/node/session-locator.mjs` | Discovers local sessions, enforces `realpath` allowlists, caches parsed transcripts by `(mtimeMs, size)` with LRU eviction, and reads non-secret pane account mappings. |
| Host I/O | `src/node/orca-accounts.mjs` | Reads signed-in accounts solely via documented `orca account list --json` and non-secret `~/.claude.json` profile metadata. |
| Host I/O | `src/node/catalog-loader.mjs` | Optional read-only loader for local dynamic model pricing catalogs (supporting both v1 flat and v2 nested `cost.text` schemas) and `displayName` fields. |
| Host I/O | `src/node/` (gateway reader) | Optional read-only reader for documented local gateway CLI commands and non-secret JSONL usage logs. Never probes undocumented HTTP ports or credential files. |
| Webview | `view/app.js`, `view/index.html`, `view/editor.html` | Controller managing `#app` and isolated `#drawer-root`, request sequence guards, polling, theme/locale toggles, and event delegation. |
| Webview | `view/treemap.js` | Squarified Treemap layout, readable 1M-window left-pane width floor, grid mode, and round-descending sorting for the `Conversation` tab. |
| Webview | `view/drawer-helpers.js` | Pure slicing, `24`-line soft folding, search-hit windowing, first-line snippet extraction, and XSS/UTF-16-surrogate-safe `<mark>` highlighting. |
| Webview | `view/loader.js` | Pure HTML renderers for the Living Context Window miniature treemap loader, ambient KPI skeleton, and drawer skeleton cards. |
| Webview | `view/styles.css`, `view/i18n.js`, `view/format.js` | Self-owned Light / Warm-Graphite Dark design tokens, overlay 5px scrollbars, `prefers-reduced-motion` rules, localization dictionaries, and HTML escaping. |

---

## 2. Session Discovery, Parsing & Security Boundaries

### Supported Local Transcript Sources
- **Claude Code**: `~/.claude/projects/<slug>/<session>.jsonl`
- **Codex**: `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (last 30 days)
- **Antigravity**: `~/Library/Application Support/orca/agy-sessions/*/brain/<id>/.system_generated/logs/transcript_full.jsonl` (falls back to `transcript.jsonl`)

Claude and Codex folder roots (`claudeDir`, `codexDir`) can be customized via plugin settings.

### Read-Only Confinement & Limits
- **Symlink escape protection**: Every candidate transcript path is validated via `realpath()` against an explicit allowlist of known agent roots **before** reading even its head bytes.
- **Bounded memory & tail windows**:
  - Transcripts larger than `64 MiB` read only the latest tail (dropping any partial first line) and surface a non-blocking truncation notice in the UI.
  - Optional local gateway JSONL usage logs read incrementally by byte offset and cap initial indexing at the latest `24 MiB`.
  - Parsed transcripts are cached in memory (`MAX_CACHED_PARSED = 12`) keyed by `(mtimeMs, size)`.
- **No secret access**: The plugin never reads OAuth tokens, vaults, keychains, API keys, password files, or undocumented local HTTP ports.

### Non-Secret Account Attribution Cascade
Each turn is assigned a subscription bucket (`agy`, `codex`, `claude`, or an explicit custom third-party provider name) and resolved in strict order:
1. Per-request account recorded in local gateway telemetry (`source: "gateway"`).
2. Per-pane Orca binding resolved from non-secret pane mapping + managed `accountId` metadata (`source: "orca-pane"`).
3. **Custom third-party provider isolation (gateway records)**: If a gateway record reports a third-party `provider` / `session_provider` without an explicit account label, it displays that provider name (`source: "provider"`) and is **never** stamped with the user's OAuth login email. (Transcript-only turns without a gateway row fall back to the agent's own subscription bucket.)
4. Active signed-in account from `orca account list --json` (`source: "orca-account"`).
5. Active signed-in account from optional local gateway CLI (`source: "gateway-account"`).
6. Non-secret `oauthAccount.emailAddress` / `organizationType` from `~/.claude.json` (`source: "local-profile"`).
7. Agent default fallback (`source: "default"`, e.g., `"Codex's own sign-in"`).

---

## 3. Token Normalization, Timing & Multi-Tier Pricing Engine

### Token & Timing Formulas
- **Uncached normalization**: All adapters normalize into `{ input, output, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, reasoning }`.
  - Codex transcripts report inclusive `input_tokens` (which already contains cached reads), so the parser subtracts `cached_input_tokens` and `cache_write_input_tokens` to prevent double-counting.
- `totalPromptTokens = input + cacheRead + cacheWrite`
- `totalAllTokens = totalPromptTokens + output`
- `cacheHitRate = totalPromptTokens > 0 ? cacheRead / totalPromptTokens : 0`
- `decodeMs = flowMs >= 50 ? flowMs : (durationMs > ttftMs + 50 ? durationMs - ttftMs : durationMs)` (`null` only when both `flowMs < 50`/absent and `durationMs` is absent)
- `tps = decodeMs > 0 && output > 0 ? output / (decodeMs / 1000) : null`

### Cost Precedence & Pricing Rules
1. **Gateway ledger effective price** (`costSource: "ledger"`), if present for the request.
2. **Model session bill (currently Claude `cost-state`)** (`costSource: "claude-cost-state"`), used only when `includePredictions` is enabled and **zero** gateway ledger prices exist (`ledgerCostCount === 0`); mixing ledger-priced and catalog-priced turns produces `costSource: "mixed"` (while ledger-priced plus unpriced turns report `costSource: "ledger"` with `unpricedCount > 0`).
3. **Multi-tier catalog engine** (`costSource: "catalog"`):
   - Checks optional dynamic local catalog first (supporting v1 flat and v2 nested `cost.text` formats), falling back to built-in verified rates (`src/core/pricing.mjs`).
   - Resolves canonical aliases (e.g., `gemini-pro-orchestrator-neon → gemini-4-neon`, `gemini-pro-orchestrator → gemini-4-carbon`, `gemini-flash-worker-agy → gemini-4-hydrogen`), strips provider prefixes (`vendor/...`), variant tags (`@default`), effort/mode suffixes (`-high`, `-medium`, `-thinking`, `-fast`, etc.), and `YYYYMMDD` snapshot dates.
   - Switches rates when `totalPromptTokens > tier.size` (e.g., `> 272K` for GPT-5.6 / GPT-6.x, `> 200K` for Gemini Pro / Grok, `> 100K` for Haiku 5.5).
   - Splits prompt cache writes into `5m` vs `1h` TTL buckets when reported.
   - Applies service-tier multipliers (`priority` / `fast`: `2.0x`, `flex` / `batch`: `0.5x`, default: `1.0x`).
   - Returns `null` (`—`) and increments `unpricedCount` when a model is absent from all catalogs (never fabricates zero).

### Friendly Model Naming
`src/core/model-labels.mjs` maps internal Antigravity orchestrator/worker IDs to readable labels (`gemini-Neon(Orchestrator)`, `gemini-Carbon(Orchestrator)`, `gemini-Flash(Worker)`, plus pattern fallbacks) and falls back to catalog `displayName` when present. Exact raw model IDs remain accessible on hover (`title`) and are always used for pricing lookups.

---

## 4. Context Window Reconstruction & Sub-1 MiB IPC Pagination

### Event-Cursor Slicing & Scaling
- Every parsed context event receives a monotonic `cursor`. Claude and Antigravity capture `eventCursor` immediately **before** the assistant response, while Codex captures it at the usage record (which can follow the assistant message in rollout logs). Unmatched gateway-only requests (such as composer predictions or failed upstream attempts) reuse the nearest transcript turn's context cursor.
- When an agent (such as Antigravity) does not record its built-in system prompt and tool schemas verbatim, `computeHarnessBaseline()` estimates the missing delta from Turn 1's actual prompt tokens minus visible transcript tokens (only when that delta exceeds `300` tokens) and presents it clearly as an estimated `System Prompt` block.
- All groups are scaled to match the turn's real billed `totalPromptTokens` using the **largest-remainder method**, guaranteeing category totals sum exactly to `usedTokens`.
- Canonical categories: `system`, `tools`, `skills`, `memory`, `files`, `tool_results`, `conversation` + `remaining`.

### Sub-1 MiB IPC Ceiling & Byte-Offset Pagination
- Orca enforces a `1 MiB` IPC ceiling per panel response, so `src/worker.mjs` guards every response strictly below `880 KiB`:
  - `dashboard.snapshot`: compacts previews, limits error rows, and trims oldest turns only if needed (recording `turnsDropped` / `errorsDropped`).
  - `dashboard.turnContext`: strips previews and trims smallest tail items if needed (recording `itemsTruncated`).
  - `dashboard.contextItem`: paginates entries using `(offset, byteOffset)` within a `<= 650 KiB` cap. Single entries larger than the cap are sliced safely on **UTF-8 character boundaries** while accounting for JSON escaping expansion (quotes/newlines/backslashes) across up to 8 convergence passes, so clicking "Load more" reconstructs the full raw text losslessly.

---

## 5. Frontend Architecture & UX Engineering

### Zero-Dependency Design & Dual-Root Isolation
- Pure HTML, CSS, and ES modules with zero bundler or runtime npm dependencies — fast startup, minimal attack surface, and easy auditing.
- `#app` (main dashboard) and `#drawer-root` (slide-over Context Inspector Drawer) are mounted as sibling DOM roots:
  - 4-second live polls update `#app` **only**, never rebuilding `#drawer-root`, resetting `.drawer-body.scrollTop`, dropping text selections, or interrupting IME typing.
  - Focus restoration only runs if `appEl.contains(document.activeElement)`.

### High-Performance Single-Scroll Drawer
- **No nested scrollbars**: `.drawer-body` is the single vertical scroll surface (`overscroll-behavior: contain;`), `body.drawer-open` locks background scroll, and `.entry-pre` uses `max-height: none; overflow: visible; white-space: pre-wrap; overflow-wrap: anywhere;`.
- **Sticky headers without clipping bugs**: `.entry-card` uses `overflow: clip;` (never `overflow: hidden;`), allowing `position: sticky; top: -1px;` headers on expanded entries.
- **Progressive rendering & CSS containment**: renders `20` cards per batch (`DRAWER_BATCH_SIZE = 20`) using `DocumentFragment` + `IntersectionObserver` (`rootMargin: '300px'`) plus a manual fallback button, with `content-visibility: auto; contain-intrinsic-size: auto 44px;` (`240px` expanded).
- **Soft folding & match-centered search**: defaults to expanding the first 3 entries and collapsing `#4..#N` with one-line monospace previews. Long entries fold at `PREVIEW_MAX_LINES = 24` / `PREVIEW_MAX_CHARS = 4_000` (single-entry items auto-expand up to `200` lines / `32_000` chars). Searching debounces at `120ms`, uses a separate `searchCollapsed` set (preserving prior collapse state when cleared), centers folded previews on the first match (`8` pre / `16` post lines), escapes every slice via `esc()`, caps `<mark class="hl">` at `200`/entry, and guards UTF-16 surrogate pair boundaries (`splitsSurrogatePair()`).
- **In-place patching & accessibility**: a single delegated listener handles expand/collapse, full-text toggle, and per-entry copy via targeted card DOM patches. The dialog exposes `aria-labelledby="drawer-title"`, captures `returnFocusEl`, focuses `#drawer-search`, traps `Tab`/`Shift+Tab`, restores focus on explicit close, and displays inline `role="alert"` banners on `append=true` page failures.

### Treemap, Loading Animation & Design Tokens
- **Squarified Treemap**: gives the used-items pane a readable width floor (`56%..92%`) on huge 1M-token windows, with `With free / Used only` and `Treemap / Grid` toggles. The `Conversation` tab sorts rounds newest-first (`round:N ... round:1`) so **Round 1 sits at the bottom** without mutating input arrays.
- **Living Context Window Loader (`view/loader.js`)**: miniature 7-category treemap + diagonal-hatched free tile with staggered breathing, scan beam sweep, 7-dot spectrum wave, in-place staged text (`0 / 900 / 2100 / 3600 ms`, cleared immediately once snapshot or error arrives), and bottom-masked matching skeletons. User-triggered refreshes and session switches update `#topbar-progress`, refresh-icon spin, `#chip-switching`, and `.content-wrap.is-switching` without destroying DOM; silent 4s polls stay invisible.
- **Concurrency & motion safety**: monotonic `snapshotReqSeq` / `turnReqSeq` (passing `snapshotSeq` into `loadTurnContext`) prevent stale responses from overwriting state. Exact self-owned Light and Warm-Graphite Dark palettes avoid host overrides, and `@media (prefers-reduced-motion: reduce)` disables **both** keyframe animations and opacity transitions.

---

## 6. Testing & Quality Gates

| Check | Command | What It Verifies |
| --- | --- | --- |
| Unit & contract tests | `npm test` | 28 hermetic `node:test` cases covering all 3 parsers, token normalization, multi-tier pricing, model/account labels, UTF-8/JSON-escape pagination, symlink escape refusal, `880 KiB` IPC caps, drawer slicing/highlighting/surrogates, round sorting, loader XSS safety, banned-branding checks, and manifest image bounds. |
| Manifest validation | `orca plugin validate .` | Schema conformance, permissions, and asset checks. |
| Surface check | `orca plugin check .` | Validates panel/editor loading graph (`view/editor.html` and modules). |
| Host test runner | `orca plugin test .` | Executes the plugin test suite through Orca's CLI. |
| Live verification | `orca plugin dev reload` | Hot-reloads the worker and webviews inside a running Orca host. |
