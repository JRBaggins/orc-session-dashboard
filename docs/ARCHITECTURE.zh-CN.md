# 技术架构与实现详解

[English](ARCHITECTURE.md) · **简体中文** | [← 返回 README](../README.zh-CN.md)

本文档详细介绍 `orc-session-dashboard` 如何安全读取本地会话数据、完成 Token 归一化与多层算价、在 Orca 的 IPC 大小限制内重建并分页传输上下文窗口，以及如何打造零依赖、高性能的前端界面。

---

## 1. 整体架构与进程边界

Orca 将插件运行在两个隔离的平面中：

- **宿主 Webview（`view/*`）**：渲染右侧边栏面板（`view/index.html`）与独立编辑标签页（`view/editor.html`）。它没有文件系统和子进程权限，只能通过 Orca 的类型化 IPC 桥（`window.orca.plugin.request`）获取数据。
- **可信 Worker（`src/worker.mjs`）**：运行在独立的 Node.js 进程中，以只读方式访问本地 Agent 对话日志、官方文档化的账号命令以及可选的本地网关遥测日志。

```mermaid
flowchart TD
    subgraph UI["宿主 Webview（零外部依赖）"]
        APP["#app — 概览、模型表、轮次与树图"]
        DRAWER["#drawer-root — 独立隔离的上下文抽屉"]
        LOADER["view/loader.js — 微缩树图加载动画"]
    end

    subgraph IPC["Orca Panel IPC（严格 < 880 KiB / 次）"]
        R1["dashboard.snapshot"]
        R2["dashboard.turnContext"]
        R3["dashboard.contextItem"]
    end

    subgraph WORKER["可信 Worker（src/worker.mjs）"]
        LOC["会话发现与路径白名单"]
        ACC["宿主账号与价格目录读取器"]
        PAR["日志解析器（Claude / Codex / Antigravity）"]
        MRG["数据合并、模型美化名与多层算价"]
        CTX["上下文重建与字节偏移分页器"]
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

### 模块职责一览

| 层级 | 路径 | 职责说明 |
| --- | --- | --- |
| 入口 | `src/worker.mjs` | 注册 IPC 处理器、严格限制 `880 KiB` 响应上限、更新状态栏摘要并节流推送 `dashboard.changed` 事件。 |
| 核心纯逻辑 | `src/core/adapters/` | Claude Code、Codex 与 Antigravity 的纯解析器（`shared.mjs`、`claude.mjs`、`codex.mjs`、`agy.mjs`）。 |
| 核心纯逻辑 | `src/core/tokens.mjs` | Token 归一化、Codex 含缓存输入去重、缓存命中率、耗时/TPS 计算及文本 Token 估算。 |
| 核心纯逻辑 | `src/core/pricing.mjs` | 多层模型算价引擎：别名映射、后缀剥离、上下文阶梯价、5m/1h 缓存写分桶与服务层级倍率。 |
| 核心纯逻辑 | `src/core/model-labels.mjs` | 友好模型名映射（如 `gemini-Neon(Orchestrator)`）与订阅徽章规范化（如 `Antigravity`、`Codex · Pro Lite`、`Claude · Max`）。 |
| 核心纯逻辑 | `src/core/merger.mjs` | 合并本地日志与可选网关记录、按订阅桶归属账号、聚合 KPI / 模型表 / 错误列表。 |
| 核心纯逻辑 | `src/core/context-builder.mjs` | 基于事件游标切片、估算内置基线增量、用最大余数法缩放 7 类占比，并实现字节偏移分页。 |
| 宿主 I/O | `src/node/session-locator.mjs` | 扫描本地会话、执行 `realpath` 白名单校验、按 `(mtimeMs, size)` 做 LRU 缓存、读取非敏感 pane 账号绑定。 |
| 宿主 I/O | `src/node/orca-accounts.mjs` | 仅通过公开的 `orca account list --json` 和 `~/.claude.json` 非秘密字段读取当前登录账号信息。 |
| 宿主 I/O | `src/node/catalog-loader.mjs` | 可选只读加载本地动态模型价格目录（同时支持 v1 扁平与 v2 嵌套 `cost.text` 结构）及 `displayName`。 |
| 宿主 I/O | `src/node/`（网关读取器） | 可选只读读取本地网关公开 CLI 与非秘密 JSONL 用量日志，绝不探测未文档化的本地 HTTP 端口或读取凭据文件。 |
| 前端视图 | `view/app.js`、`view/index.html`、`view/editor.html` | 控制器：维护 `#app` 与 `#drawer-root` 双根隔离、并发请求序号守卫、轮询、主题/语言切换与事件委托。 |
| 前端视图 | `view/treemap.js` | Squarified Treemap 布局、1M 大窗口左侧最小可读宽度保护、网格视图及「会话内容」轮次倒序排列。 |
| 前端视图 | `view/drawer-helpers.js` | 纯切片、24 行长内容软折叠、搜索命中窗口居中、单行摘要提取与 XSS/UTF-16 代理对安全高亮。 |
| 前端视图 | `view/loader.js` | 纯 HTML 渲染微缩 7 类树图加载动画、渐隐 KPI 骨架屏与抽屉加载骨架卡。 |
| 前端视图 | `view/styles.css`、`view/i18n.js`、`view/format.js` | 独立 Light / Warm-Graphite Dark 设计变量、5px 悬浮细滚动条、`prefers-reduced-motion` 降级、中英文词典及 HTML 转义。 |

---

## 2. 会话发现、解析与安全边界

### 支持的本地日志来源
- **Claude Code**：`~/.claude/projects/<slug>/<session>.jsonl`
- **Codex**：`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`（默认回看最近 30 天）
- **Antigravity**：`~/Library/Application Support/orca/agy-sessions/*/brain/<id>/.system_generated/logs/transcript_full.jsonl`（不存在时回退到 `transcript.jsonl`）

Claude 与 Codex 的根目录均可在插件设置（`claudeDir`、`codexDir`）中自定义。

### 只读边界与资源上限
- **防止符号链接越界**：每个候选日志文件在读取哪怕头部字节前，都会经过 `realpath()` 与允许根目录白名单校验，越界符号链接直接跳过。
- **可控内存与尾部窗口**：
  - 对超过 `64 MiB` 的超大对话日志，仅解析最新尾部（自动丢弃残缺首行）并在界面提示。
  - 可选本地网关 JSONL 日志采用增量字节偏移索引，首次索引上限为最新 `24 MiB`。
  - 解析结果按 `(mtimeMs, size)` 缓存在内存中（`MAX_CACHED_PARSED = 12`）。
- **零秘密访问**：绝不读取 OAuth Token、Keychain、Vault、API Key、密码文件或未文档化的本地 HTTP 端口。

### 非秘密账号与订阅归属优先级
每个轮次会被归入对应订阅桶（`agy`、`codex`、`claude` 或显式第三方 provider 名称），按以下顺序解析：
1. 本地网关记录中明确给出的单请求账号（`source: "gateway"`）。
2. 非秘密 pane 绑定文件映射到的 Orca 托管账号（`source: "orca-pane"`）。
3. **第三方自定义 provider 隔离（网关记录）**：当网关记录包含第三方 `provider` / `session_provider` 且未提供显式账号时，直接显示 provider 名（`source: "provider"`），**绝不**误标用户的 OAuth 登录邮箱。（纯本地日志轮次无网关行时，按所属 Agent 订阅桶兜底。）
4. `orca account list --json` 返回的活跃登录账号（`source: "orca-account"`）。
5. 本地网关 CLI 返回的活跃账号（`source: "gateway-account"`）。
6. `~/.claude.json` 中的非秘密 `oauthAccount.emailAddress` / `organizationType`（`source: "local-profile"`）。
7. Agent 默认兜底标签（`source: "default"`，例如 `"Codex's own sign-in"`）。

---

## 3. Token 归一化、耗时与多层算价引擎

### Token 与耗时口径
- **统一非包含式口径**：所有解析器统一输出 `{ input, output, cacheRead, cacheWrite, cacheWrite5m, cacheWrite1h, reasoning }`。
  - Codex 原始日志里的 `input_tokens` 已经包含了缓存读取部分，因此解析时会自动减去 `cached_input_tokens` 与 `cache_write_input_tokens`，杜绝重复计数。
- `totalPromptTokens = input + cacheRead + cacheWrite`
- `totalAllTokens = totalPromptTokens + output`
- `cacheHitRate = totalPromptTokens > 0 ? cacheRead / totalPromptTokens : 0`
- `decodeMs = flowMs >= 50 ? flowMs : (durationMs > ttftMs + 50 ? durationMs - ttftMs : durationMs)`（仅当 `flowMs < 50`/缺失且 `durationMs` 也缺失时为 `null`）
- `tps = decodeMs > 0 && output > 0 ? output / (decodeMs / 1000) : null`

### 费用优先级与计价规则
1. **本地网关记录的生效价格**（`costSource: "ledger"`）。
2. **大模型会话账单（当前为 Claude `cost-state`）**（`costSource: "claude-cost-state"`）：仅在开启 `includePredictions` 且**没有任何**网关实付价（`ledgerCostCount === 0`）时使用；同时存在网关价与目录价轮次时为 `costSource: "mixed"`（网关价 + 未定价轮次仍报 `costSource: "ledger"` 并计入 `unpricedCount`）。
3. **多层目录算价引擎**（`costSource: "catalog"`）：
   - 优先使用可选本地动态目录（兼容 v1 扁平与 v2 嵌套 `cost.text` 结构），未命中时回退至内置校验费率（`src/core/pricing.mjs`）。
   - 解析别名（如 `gemini-pro-orchestrator-neon → gemini-4-neon`、`gemini-pro-orchestrator → gemini-4-carbon`、`gemini-flash-worker-agy → gemini-4-hydrogen`），自动剥离供应商前缀、变体标签（`@default`）、推理强度后缀（`-high`、`-medium`、`-thinking` 等）及日期快照。
   - 按 `totalPromptTokens > tier.size` 切换阶梯价（如 GPT-5.6 / GPT-6.x `> 272K`、Gemini Pro / Grok `> 200K`、Haiku 5.5 `> 100K`）。
   - 区分 `5m` 与 `1h` 两种提示词缓存写入费率。
   - 支持服务层级倍率（`priority` / `fast`: `2.0x`、`flex` / `batch`: `0.5x`、标准: `1.0x`）。
   - 未知模型严格返回 `null`（显示为 `—`）并计入 `unpricedCount`，绝不伪造 `$0`。

### 友好模型名映射
`src/core/model-labels.mjs` 将 Antigravity 编排器/工作器内部 ID 映射为易读名称（`gemini-Neon(Orchestrator)`、`gemini-Carbon(Orchestrator)`、`gemini-Flash(Worker)`），其余模型优先使用目录 `displayName`。原始模型 ID 保留在悬停 `title` 提示中，且算价始终基于原始 ID。

---

## 4. 上下文窗口重建与 Sub-1 MiB 分页协议

### 事件游标切片与占比缩放
- 每条解析出的上下文事件都分配递增 `cursor`。Claude 与 Antigravity 在助手响应**之前**记录 `eventCursor`，Codex 则在用量记录到达时捕获（在 rollout 日志中可能位于助手消息之后）；未匹配到日志轮次的纯网关请求（如预测请求或上游失败重试）会复用最近日志轮次的上下文游标。
- 当某些 Agent（如 Antigravity）不在日志中明文写入内置系统提示词和工具定义时，`computeHarnessBaseline()` 会用首轮真实 prompt token 减去可见文本估算基线差值（仅当差值大于 `300` token 时生成），并明确标注为估算的「系统提示词」块。
- 所有分组使用**最大余数法**按比例缩放到当轮真实计费的 `totalPromptTokens`，确保 7 类总和严格等于 `usedTokens`。
- 7 个标准分类：`system`、`tools`、`skills`、`memory`、`files`、`tool_results`、`conversation`，外加 `remaining`（剩余空间）。

### Sub-1 MiB IPC 上限与字节偏移分页
- Orca 对单次面板 IPC 响应有 `1 MiB` 硬上限，因此 `src/worker.mjs` 将所有响应严格控制在 `880 KiB` 以内：
  - `dashboard.snapshot`：超限时先缩短预览与错误列表，必要时仅裁剪最早轮次（并记录 `turnsDropped` / `errorsDropped`）。
  - `dashboard.turnContext`：超限时清空预览并从尾部裁剪最小条目（记录 `itemsTruncated`）。
  - `dashboard.contextItem`：按 `(offset, byteOffset)` 分页（单页 `<= 650 KiB`）。即使单条内容超过 IPC 上限，也会在 **UTF-8 字符边界**上切片，并通过最多 8 次收敛循环估算 JSON 转义膨胀（引号、换行、反斜杠），确保点击「加载后续内容」可无损拼回全文。

---

## 5. 前端架构与 UX 性能工程

### 零依赖与双根隔离
- 纯 HTML、CSS 与原生 ES Module，无打包器、无第三方运行时依赖，启动快、攻击面小、便于审计。
- 主看板 `#app` 与侧边抽屉 `#drawer-root` 为平级兄弟节点：
  - 4 秒后台轮询**只更新 `#app`**，绝不重建 `#drawer-root`，不会重置抽屉 `scrollTop`、丢失划词选中或打断输入法。
  - 焦点恢复仅在 `appEl.contains(document.activeElement)` 时执行。

### 单滚动面高性能抽屉
- **彻底告别双滚动条**：`.drawer-body` 是唯一纵向滚动容器（`overscroll-behavior: contain;`），`body.drawer-open` 锁定背景滚动，`.entry-pre` 不设 `max-height` 或 `overflow: auto`。
- **不失效的吸顶头**：`.entry-card` 使用 `overflow: clip;`（而非 `overflow: hidden;`），保证展开条目的 `position: sticky; top: -1px;` 标题头稳定吸顶。
- **分批挂载与渲染隔离**：每批仅渲染 `20` 张卡片（`DRAWER_BATCH_SIZE = 20`），配合 `DocumentFragment`、`IntersectionObserver`（`rootMargin: '300px'`）与手动兜底按钮；使用 `content-visibility: auto; contain-intrinsic-size: auto 44px;`（展开态 `240px`）。
- **软折叠与搜索自动定位**：默认仅展开前 3 条，其余折叠并展示单行等宽摘要。长内容在 `24` 行 / `4000` 字符处软折叠（单条查看时在 `200` 行 / `32000` 字符内自动展开全文）。搜索支持 `120ms` 防抖、独立的 `searchCollapsed` 状态（清空搜索自动还原之前折叠态）、命中窗口自动居中（前 `8` 行 / 后 `16` 行）、全量 `esc()` 转义、每条最多 `200` 个 `<mark class="hl">` 高亮上限，以及 UTF-16 代理对边界保护（`splitsSurrogatePair()`）。
- **原地 patch 与无障碍**：整个条目列表仅绑定一个事件委托监听器；展开/收起、展开全文、单条复制都做原地 DOM 更新。弹窗具备 `aria-labelledby="drawer-title"`、打开自动聚焦搜索框、`Tab`/`Shift+Tab` 焦点陷阱、显式关闭恢复原焦点，并在 `append=true` 分页失败时于底部展示 `role="alert"` 内联错误提示。

### 树图、加载动画与设计令牌
- **Squarified Treemap**：在 1M 大窗口下为已用区保留 `56%..92%` 的可读下限宽度，提供「含剩余 / 仅已用」和「树图 / 网格」切换；切到「会话内容」标签时按轮次号倒序（`round:N ... round:1`），**第 1 轮置底**且不修改原数组。
- **微缩 7 类树图加载动画（`view/loader.js`）**：交错呼吸动画、轻扫光束、7 色光谱波、原地更新 `textContent` 的分阶段文案（`0 / 900 / 2100 / 3600 ms`，收到快照或报错立即清理定时器）以及渐隐同构骨架屏。用户主动刷新/切换时，顶栏 2px 光谱进度条、`#chip-switching` 切换标签与 `0.54` 透明度柔淡即时生效而不销毁 DOM；4 秒静默轮询完全无感。
- **并发与动效降级**：递增的 `snapshotReqSeq` / `turnReqSeq`（含 `snapshotSeq` 传入 `loadTurnContext`）杜绝过期数据覆盖。自带独立 Light / Warm-Graphite Dark 色板，`@media (prefers-reduced-motion: reduce)` 同时禁用关键帧动画与透明度过渡。

---

## 6. 测试与质量门禁

| 检查项 | 命令 | 验证范围 |
| --- | --- | --- |
| 单元与契约测试 | `npm test` | 28 个隔离的 `node:test` 用例，覆盖三大解析器、Token 归一化、多层算价、模型/账号标签、UTF-8/转义分页、符号链接防护、`880 KiB` IPC 上限、抽屉切片/高亮/代理对、轮次倒序、加载器 XSS 安全、禁用品牌检查与图片尺寸/大小限制。 |
| Manifest 校验 | `orca plugin validate .` | 校验清单 Schema、权限与资源路径。 |
| 视图依赖检查 | `orca plugin check .` | 校验自定义编辑器及模块加载图。 |
| 宿主测试命令 | `orca plugin test .` | 通过 Orca CLI 运行插件测试套件。 |
| 本地热重载验证 | `orca plugin dev reload` | 在运行中的 Orca 宿主内重载 worker 与前端视图。 |
