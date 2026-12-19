<p align="center">
  <img src="src-tauri/icons/icon.png" width="140" alt="TokenStats icon">
</p>

<h1 align="center">TokenStats</h1>

<p align="center">
  Token usage and API-equivalent cost across every AI coding agent, in one local dashboard.
</p>

<p align="center">
  <a href="https://github.com/Panther114/TokenStats/releases/latest"><img src="https://img.shields.io/github/v/release/Panther114/TokenStats?label=release&color=e07a52" alt="Latest release"></a>
  <a href="https://github.com/Panther114/TokenStats/releases"><img src="https://img.shields.io/github/downloads/Panther114/TokenStats/total?color=e07a52" alt="Downloads"></a>
  <img src="https://img.shields.io/badge/platform-Windows%2010%20%7C%2011-555" alt="Platform">
  <img src="https://img.shields.io/badge/built%20with-Tauri%202-24c8db" alt="Tauri 2">
</p>

<p align="center">
  <a href="https://github.com/Panther114/TokenStats/releases/latest"><b>Download for Windows</b></a>
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="TokenStats dashboard" width="100%">
</p>

## Features

- **19 harnesses:** Claude Code (including subagents), Codex (including native subagents and isolated worker threads), OpenCode, Evernight, Gemini CLI, Qwen Code, GitHub Copilot CLI, DeepSeek Harness, Amp, Goose, Kimi CLI, Grok CLI and more, detected automatically.
- **Cost:** API-equivalent spend from public list prices (LiteLLM and models.dev), including cache rates and long-context tiers. Prices refresh automatically once a day and within the hour when a newly used model has no price; models listed only by resellers take the most common listed price. Each release build embeds a fresh price snapshot.
- **Insight:** contribution heatmaps, daily tokens or cost split by harness or by model (top 10 models plus an aggregated Others series), cache hit rates, streaks, peak hours and a sortable per-model table.
- **Diagnostics:** per-provider usage and API-equivalent cost for each weekly reset cycle (set to the hour), averages, spending trend, projection of the running cycle, and a subsidy multiplier from the monthly plan price.
- **Ranges:** 7 days, 30 days, 90 days, 1 year, all time, or a custom date range.
- **Private:** reads local log files read-only; the only network requests are the automatic price refreshes.

## Installation

Download `TokenStats_<version>_x64-setup.exe` from [Releases](https://github.com/Panther114/TokenStats/releases/latest) and run it. No administrator rights are required.

## Building from Source

```bash
pnpm install
pnpm tauri build
```

Provider adapters, data locations and pricing rules are documented in [`src-tauri/src/providers/`](src-tauri/src/providers/). Parsing and deduplication follow [ccusage](https://github.com/ccusage/ccusage); provider logos come from [lobe-icons](https://github.com/lobehub/lobe-icons) (MIT).

### OpenCode and Evernight Session Accounting

OpenCode and Evernight share one database format, and not every model call in it leaves an assistant message. Compaction summaries are stored as separate `compaction` rows with their own usage. Title generation, failed steps and responses removed by a revert add only to the running totals of their session. TokenStats counts the compaction rows and adds, for each session, the part of the session totals not covered by counted rows as one entry attributed to the session's model. Sessions deleted from the live database are read from backup copies beside it (`opencode.db.bak*` or `evernight.db.bak*`) when such copies exist; each session is taken from a single store, so nothing is counted twice.

### Evernight

Evernight is read from two sources, both detected automatically:

- **Local sessions:** `evernight.db` in the Evernight data directory (`%LOCALAPPDATA%/Evernight`, or `EVERNIGHT_HOME`). Every response is counted with its model, time and token counts. Responses that were billed by the Evernight plan have no public USD price, so their cost reads $0.
- **Usage exports:** JSON Lines files exported from Evernight's Usage page. Export from Evernight, then place the file in `%LOCALAPPDATA%/Evernight/usage-exports` or in the folder named by `EVERNIGHT_USAGE_DIR`, or select it as a custom path under TokenStats Settings. Exports carry the credits each request consumed. The Evernight credits table reports Normal and Crimson credits without converting them to USD.

Plan responses inside the period covered by an export are taken from the export, so a response present in both sources is counted once.

### Codex worker threads

Some Codex subagent bridges launch workers in an isolated temporary `CODEX_HOME` and mark the thread ephemeral; no transcript is left behind, so its tokens cannot be counted. TokenStats also reads rollouts from sibling Codex homes next to `~/.codex` (for example `~/.codex-subagents/sessions`), as well as the usual `~/.codex/sessions` and `~/.codex/archived_sessions`. A bridge only needs to run its worker non-ephemerally and keep its `sessions/` tree in one of these homes. Usage is attributed to the provider recorded in the thread's `session_meta.model_provider` (such as `opencode-go`), so non-OpenAI Codex providers use their own price entries.
