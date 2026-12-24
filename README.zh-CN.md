# orc-session-dashboard

[English](README.md) · **简体中文**

一个专为 [Orca](https://orca.dev) 打造的实时、只读**会话用量与上下文窗口看板**——让你一眼看清每一次 AI 编程对话花了多少 Token、多少钱、缓存命中如何、用的是哪个登录账号/订阅，以及上下文窗口里到底装了什么。

![Session Dashboard 封面预览](assets/cover.webp)

> **脱敏说明：** 本文档中的所有截图均使用 **100% 合成演示数据**（`alex@example.com`、`/workspace/open-relay`），不包含任何真实账号、邮箱或本地会话记录。

---

## 这是干嘛的？（通俗介绍）

用 **Claude Code**、**Codex** 或 **Antigravity** 写代码时，一个对话经常会在不同模型和不同订阅账号之间来回调用，悄悄消耗数百万 Token。平时这些信息像个“黑盒”。

**Session Dashboard** 就是装在 Orca 里的“透明仪表盘 + X 光机”：

- **实时用量仪表盘**：直观展示总 Token、请求数、报错数、缓存命中率、输出速度（TPS）、首字耗时（TTFT）与预估费用（USD）。
- **模型与账号透明归属**：显示易读的模型名（例如 `gemini-Neon(Orchestrator)`、`gemini-Flash(Worker)`、`GPT-6.3 Astra`），并标明登录邮箱与订阅徽章（如 `Antigravity` 或 `Codex · Pro Lite`），即使同一个会话混用多个订阅也能一眼分辨；网关记录中的第三方 provider 会独立显示名称，不会被误标为 OAuth 邮箱。
- **上下文窗口透视**：用 7 类色块面积图（系统提示词、工具、技能、记忆、文件、工具结果、会话内容 + 剩余空间）展示 AI 的“记忆”被谁占满了。点击任意具体条目色块或行，就能在侧滑抽屉里查看、搜索、复制其原始内容（聚合的“另外 N 项”色块会筛选对应分类，剩余空间色块仅作展示），且没有嵌套内滚动条。

---

## 界面预览

### 完整看板（浅色 & 暖石墨深色）

| 浅色模式 | 深色模式 |
| --- | --- |
| ![浅色模式完整看板](assets/screenshot-light.webp) | ![深色模式完整看板](assets/screenshot-dark.webp) |

### 单滚动上下文抽屉 & 480px 中文窄边栏

| 单滚动上下文检查抽屉（24 行软折叠） | 480px 右侧边栏（简体中文，浅色与深色） |
| --- | --- |
| ![单滚动上下文抽屉，长内容 24 行软折叠并带单条复制](assets/screenshot-drawer.webp) | ![480px 中文窄边栏浅色与深色对比](assets/screenshot-zh.webp) |

### 微缩 7 类上下文树图加载动画

![浅色与深色微缩 7 类上下文树图加载动画对比](assets/screenshot-loader.webp)

---

## 怎么使用？

### 1. 安装与打开
- **从 Orca 插件市场安装**：在 Orca 内搜索 **`Session Dashboard`**（`jrbaggins.orc-session-dashboard`）一键安装。
- **从源码本地加载（开发调试）**：
  ```bash
  orca plugin dev load . --approve
  ```
- 安装后可通过点击底部状态栏 **Session**、运行命令 **Session Dashboard: Toggle Right Sidebar**，或新建 `.sessiondash` 标签页（宽屏双栏视图）随时打开。

### 2. 日常三步用法
1. **先看全局**：通过顶部 5 格 KPI 和**模型与账号**表格，快速定位慢模型、高花费、低缓存命中或报错轮次。
2. **排查单轮**：在**请求轮次**列表中搜索或按 `全部 / 对话 / 报错` 筛选，点选任意一轮即可查看它的路由路径、耗时分布（思考 / 等待 / 流式输出）以及关联的上下文窗口视图（日志未记录内置提示词时会估算基线；未匹配到的纯网关请求复用最近轮次）。
3. **细看原文**：在**树图 / 网格**视图与**含剩余 / 仅已用**之间切换，按分类筛选（切到**会话内容**标签时按轮次从新到旧排序，**第 1 轮在最底部**）；点击任意具体条目方块或行打开侧滑抽屉，支持防抖搜索、高亮定位、展开 24 行以外的长内容，以及复制单条或全部已加载条目。

### 3. 可选设置

| 设置项 | 默认值 | 说明 |
| --- | --- | --- |
| `language` | `auto` | 界面语言（`auto` 跟随 Orca、`zh-CN`、`en`）。 |
| `theme` | `auto` | 颜色主题（`auto` 跟随系统/Orca、`light`、`dark`）。 |
| `includePredictions` | `true` | 是否在统计与列表中包含输入框预测请求。 |
| `pollIntervalSeconds` | `4` | 自动刷新间隔（`2`–`30` 秒）。 |
| `claudeDir` / `codexDir` | `""` | 自定义 Claude Code / Codex 日志目录（留空使用 `~/.claude` / `~/.codex`）。 |

---

## 它是怎么做到的？（零基础也能看懂）

所有计算都在**你的电脑本地**完成，不上传任何数据，大致分为 4 步：

1. **读取本地记录**：后台助手（Orca *trusted worker*）直接以只读方式读取 Claude Code、Codex、Antigravity 本来就保存在你电脑里的对话日志，并通过公开的 `orca account list --json` 获取非敏感登录邮箱（若本机装有本地网关遥测，也会可选补充更精细的耗时与价格）。
2. **统一清洗与算价**：纯 JavaScript 模块把不同工具格式各异的 Token 数字对齐（防止缓存被重复计数），换上好懂的模型名，再按“网关实付价 → Claude 会话账单（开启预测且无网关价时）→ 多层目录费率”的优先级算出美元花费。
3. **安全分片传给界面**：把每一轮的上下文按 7 大类切好并按比例对齐；遇到超长文本时自动按安全大小（`< 880 KiB`）分块发送，避免 Orca 卡顿。
4. **轻量渲染不打断阅读**：前端不套任何笨重框架；主看板和侧滑抽屉彻底分开挂在两块区域里，所以每 4 秒后台自动刷新时，你在抽屉里翻看原文、划词复制或输入搜索词都完全不会被跳走。

### 用到的技术一览

| 组成 | 使用的技术 | 为什么这么选 |
| --- | --- | --- |
| 后台数据助手 | **Node.js（ES Modules）** | Orca 内置运行时、无需额外装依赖、便于严格限制只读路径。 |
| 插件界面 | **原生 HTML + CSS + JavaScript（ESM）** | 零外部依赖、打开极快、代码干净易审计，自带独立浅色/深色色板。 |
| 图表与动效 | **纯 CSS 矩形树图 + 关键帧动画** | 任意缩放都清晰、支持系统“减弱动态效果”设置，不背笨重图表库。 |
| 测试与校验 | **Node `node:test` + `orca plugin` CLI** | 28 个快速隔离单测，配合清单、依赖与图片体积自动校验。 |

> 想了解完整架构图、算价公式、UTF-8 字节偏移分页、符号链接安全防护和抽屉性能优化细节？
> 请查看专门的技术文档：**[技术架构与实现详解](docs/ARCHITECTURE.zh-CN.md)**（[English](docs/ARCHITECTURE.md)）。

---

## 隐私与支持来源

- **100% 本地只读**：不上传任何对话数据，不改动原始日志，绝不读取 API Key、OAuth Token、钥匙串或凭据保险库。
- **支持的工具**：Claude Code（`~/.claude/projects/`）、Codex（`~/.codex/sessions/`）、Antigravity（`agy-sessions`）。

## 本地开发

```bash
orca plugin types .
orca plugin validate .
orca plugin check .
npm test
```

## 协议

MIT
